//! Cross-platform process tree management.
//!
//! Provides efficient process tree enumeration and termination without
//! requiring processes to be spawned with `detached: true`.
//!
//! # Platform Implementation
//! - **Linux**: Reads `/proc/{pid}/children` recursively
//! - **macOS**: Uses `libproc` (`proc_listchildpids`)
//! - **Windows**: Uses `CreateToolhelp32Snapshot` to build parent-child
//!   relationships and checks each one by start time, because Windows keeps the
//!   parent number of a process after the parent has ended and gives that number
//!   to new processes

use napi_derive::napi;

#[cfg(target_os = "linux")]
mod platform {
	use std::fs;

	/// Collect all descendant PIDs of `pid` into `pids`.
	/// Skips branches when `/proc/{pid}/children` cannot be read.
	pub fn collect_descendants(pid: i32, pids: &mut Vec<i32>) {
		let children_path = format!("/proc/{pid}/task/{pid}/children");
		let Ok(content) = fs::read_to_string(&children_path) else {
			return;
		};

		for part in content.split_whitespace() {
			if let Ok(child_pid) = part.parse::<i32>() {
				pids.push(child_pid);
				collect_descendants(child_pid, pids);
			}
		}
	}

	/// Send `signal` to `pid`.
	/// Returns true when the signal is delivered successfully.
	pub fn kill_pid(pid: i32, signal: i32) -> bool {
		// SAFETY: libc::kill is safe to call with any pid/signal combination
		unsafe { libc::kill(pid, signal) == 0 }
	}

	/// Get the process group id for `pid`.
	/// Returns `None` when the process does not exist or is inaccessible.
	pub fn process_group_id(pid: i32) -> Option<i32> {
		// SAFETY: `libc::getpgid` is safe to call with any pid
		let pgid = unsafe { libc::getpgid(pid) };
		if pgid < 0 { None } else { Some(pgid) }
	}

	/// Send `signal` to the process group `pgid`.
	/// Returns true when the signal is delivered successfully.
	pub fn kill_process_group(pgid: i32, signal: i32) -> bool {
		// SAFETY: libc::kill is safe to call with any pid/signal combination
		unsafe { libc::kill(-pgid, signal) == 0 }
	}
}

#[cfg(target_os = "macos")]
mod platform {
	use std::ptr;

	#[link(name = "proc", kind = "dylib")]
	unsafe extern "C" {
		fn proc_listchildpids(ppid: i32, buffer: *mut i32, buffersize: i32) -> i32;
	}

	/// Collect all descendant PIDs of `pid` into `pids` using libproc.
	/// Skips branches when libproc returns no children.
	pub fn collect_descendants(pid: i32, pids: &mut Vec<i32>) {
		// First call to get count
		// SAFETY: passing null buffer with size 0 to query child count is valid per
		// libproc API.
		let count = unsafe { proc_listchildpids(pid, ptr::null_mut(), 0) };
		if count <= 0 {
			return;
		}

		let mut buffer = vec![0i32; count as usize];
		// SAFETY: buffer is correctly sized and aligned for `count` i32 elements.
		let actual = unsafe {
			proc_listchildpids(pid, buffer.as_mut_ptr(), (buffer.len() * size_of::<i32>()) as i32)
		};

		if actual <= 0 {
			return;
		}

		// proc_listchildpids already converts proc_listpids' byte count to PIDs.
		// Bound the returned element count to the initialized allocation.
		let child_count = (actual as usize).min(buffer.len());
		for &child_pid in &buffer[..child_count] {
			if child_pid > 0 {
				pids.push(child_pid);
				collect_descendants(child_pid, pids);
			}
		}
	}

	/// Send `signal` to `pid`.
	/// Returns true when the signal is delivered successfully.
	pub fn kill_pid(pid: i32, signal: i32) -> bool {
		// SAFETY: libc::kill is safe to call with any pid/signal combination
		unsafe { libc::kill(pid, signal) == 0 }
	}

	/// Get the process group id for `pid`.
	/// Returns `None` when the process does not exist or is inaccessible.
	pub fn process_group_id(pid: i32) -> Option<i32> {
		// SAFETY: libc::getpgid is safe to call with any pid
		let pgid = unsafe { libc::getpgid(pid) };
		if pgid < 0 { None } else { Some(pgid) }
	}

	/// Send `signal` to the process group `pgid`.
	/// Returns true when the signal is delivered successfully.
	pub fn kill_process_group(pgid: i32, signal: i32) -> bool {
		// SAFETY: libc::kill is safe to call with any pid/signal combination
		unsafe { libc::kill(-pgid, signal) == 0 }
	}
}

/// Selects the real descendants of a process from a process table.
///
/// Independent of the platform, so it can be tested with made-up tables.
#[cfg(any(target_os = "windows", test))]
mod descendants {
	use std::collections::{HashMap, HashSet};

	/// One process, read while `_keep_open` held it open. An open process keeps
	/// its number, so no other process can get that number during the walk.
	pub struct Process<K> {
		pub pid:       u32,
		pub parent:    u32,
		pub started:   u64,
		pub _keep_open: K,
	}

	/// All descendants of `root` as (number, start time), parents before children.
	///
	/// `children` maps a parent number to the numbers that name it as parent.
	/// `open` reads one process, or returns `None` when that is not possible.
	///
	/// A process counts as a child only when it still names the parent and is not
	/// older than it. A process that cannot be read is left out, together with
	/// everything below it. No number is visited twice.
	pub fn collect<K>(
		root: Process<K>,
		children: &HashMap<u32, Vec<u32>>,
		open: impl Fn(u32) -> Option<Process<K>>,
	) -> Vec<(u32, u64)> {
		let mut visited = HashSet::from([root.pid]);
		let mut found = Vec::new();
		// (index of the parent in `opened`, number of the possible child)
		let mut pending = Vec::new();
		let mut opened = vec![root];
		let queue_children = |index: usize, pid: u32, pending: &mut Vec<(usize, u32)>| {
			if let Some(pids) = children.get(&pid) {
				pending.extend(pids.iter().rev().map(|&child| (index, child)));
			}
		};
		queue_children(0, opened[0].pid, &mut pending);

		while let Some((parent_index, pid)) = pending.pop() {
			if !visited.insert(pid) {
				continue;
			}
			let Some(process) = open(pid) else {
				continue;
			};
			let parent = &opened[parent_index];
			if process.parent != parent.pid || process.started < parent.started {
				continue;
			}
			found.push((pid, process.started));
			opened.push(process);
			queue_children(opened.len() - 1, pid, &mut pending);
		}

		found
	}
}

#[cfg(target_os = "windows")]
mod platform {
	use std::{collections::HashMap, mem, ptr};

	use super::descendants::{self, Process};

	#[repr(C)]
	#[allow(non_snake_case, reason = "Windows PROCESSENTRY32W field names must match Win32 ABI")]
	struct PROCESSENTRY32W {
		dwSize:              u32,
		cntUsage:            u32,
		th32ProcessID:       u32,
		th32DefaultHeapID:   usize,
		th32ModuleID:        u32,
		cntThreads:          u32,
		th32ParentProcessID: u32,
		pcPriClassBase:      i32,
		dwFlags:             u32,
		szExeFile:           [u16; 260],
	}

	#[repr(C)]
	#[derive(Default)]
	#[allow(non_snake_case, reason = "Windows FILETIME field names must match Win32 ABI")]
	struct FILETIME {
		dwLowDateTime:  u32,
		dwHighDateTime: u32,
	}

	#[repr(C)]
	#[allow(non_snake_case, reason = "Windows field names must match Win32 ABI")]
	struct PROCESS_BASIC_INFORMATION {
		ExitStatus:                   i32,
		PebBaseAddress:               *mut std::ffi::c_void,
		AffinityMask:                 usize,
		BasePriority:                 i32,
		UniqueProcessId:              usize,
		InheritedFromUniqueProcessId: usize,
	}

	type Handle = *mut std::ffi::c_void;
	const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;
	const TH32CS_SNAPPROCESS: u32 = 0x00000002;
	const PROCESS_TERMINATE: u32 = 0x0001;
	// Also granted for elevated processes of the same user.
	const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
	const PROCESS_BASIC_INFORMATION_CLASS: i32 = 0;

	#[link(name = "kernel32")]
	unsafe extern "system" {
		fn CreateToolhelp32Snapshot(dwFlags: u32, th32ProcessID: u32) -> Handle;
		fn Process32FirstW(hSnapshot: Handle, lppe: *mut PROCESSENTRY32W) -> i32;
		fn Process32NextW(hSnapshot: Handle, lppe: *mut PROCESSENTRY32W) -> i32;
		fn CloseHandle(hObject: Handle) -> i32;
		fn OpenProcess(dwDesiredAccess: u32, bInheritHandle: i32, dwProcessId: u32) -> Handle;
		fn TerminateProcess(hProcess: Handle, uExitCode: u32) -> i32;
		fn GetProcessTimes(
			hProcess: Handle,
			lpCreationTime: *mut FILETIME,
			lpExitTime: *mut FILETIME,
			lpKernelTime: *mut FILETIME,
			lpUserTime: *mut FILETIME,
		) -> i32;
	}

	#[link(name = "ntdll")]
	unsafe extern "system" {
		fn NtQueryInformationProcess(
			ProcessHandle: Handle,
			ProcessInformationClass: i32,
			ProcessInformation: *mut std::ffi::c_void,
			ProcessInformationLength: u32,
			ReturnLength: *mut u32,
		) -> i32;
	}

	/// A handle that is closed when it goes out of scope.
	struct OwnedHandle(Handle);

	impl OwnedHandle {
		fn new(handle: Handle) -> Option<Self> {
			(!handle.is_null() && handle != INVALID_HANDLE_VALUE).then_some(Self(handle))
		}

		fn open_process(pid: u32, access: u32) -> Option<Self> {
			// SAFETY: OpenProcess accepts any number; the result is checked.
			Self::new(unsafe { OpenProcess(access, 0, pid) })
		}

		/// Start time of the process, in 100 ns steps since 1601.
		fn started(&self) -> Option<u64> {
			let mut created = FILETIME::default();
			let (mut exited, mut kernel, mut user) =
				(FILETIME::default(), FILETIME::default(), FILETIME::default());
			// SAFETY: the handle is open and all four pointers are valid.
			let ok = unsafe {
				GetProcessTimes(self.0, &raw mut created, &raw mut exited, &raw mut kernel, &raw mut user)
			};
			let started = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
			(ok != 0 && started != 0).then_some(started)
		}

		/// Number of the process that started this one.
		fn parent(&self) -> Option<u32> {
			let mut info = mem::MaybeUninit::<PROCESS_BASIC_INFORMATION>::zeroed();
			// SAFETY: the handle is open, and the buffer has the size that is passed.
			let status = unsafe {
				NtQueryInformationProcess(
					self.0,
					PROCESS_BASIC_INFORMATION_CLASS,
					info.as_mut_ptr().cast(),
					mem::size_of::<PROCESS_BASIC_INFORMATION>() as u32,
					ptr::null_mut(),
				)
			};
			if status < 0 {
				return None;
			}
			// SAFETY: every bit pattern is valid for these fields, and the call
			// succeeded.
			let info = unsafe { info.assume_init() };
			u32::try_from(info.InheritedFromUniqueProcessId).ok()
		}
	}

	impl Drop for OwnedHandle {
		fn drop(&mut self) {
			// SAFETY: the handle is valid and closed only here.
			unsafe { CloseHandle(self.0) };
		}
	}

	/// Read one process through a single handle, so that all values belong to the
	/// same process.
	fn open(pid: u32) -> Option<Process<OwnedHandle>> {
		let handle = OwnedHandle::open_process(pid, PROCESS_QUERY_LIMITED_INFORMATION)?;
		let started = handle.started()?;
		let parent = handle.parent()?;
		Some(Process { pid, parent, started, _keep_open: handle })
	}

	/// Build a map of `parent_pid` -> [`child_pids`] for all processes.
	fn build_process_tree() -> HashMap<u32, Vec<u32>> {
		let mut tree: HashMap<u32, Vec<u32>> = HashMap::new();

		// SAFETY: Toolhelp snapshot APIs are called with initialized structs and valid
		// handles.
		unsafe {
			let Some(snapshot) = OwnedHandle::new(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0))
			else {
				return tree;
			};

			let mut entry: PROCESSENTRY32W = mem::zeroed();
			entry.dwSize = mem::size_of::<PROCESSENTRY32W>() as u32;

			if Process32FirstW(snapshot.0, &raw mut entry) != 0 {
				loop {
					tree
						.entry(entry.th32ParentProcessID)
						.or_default()
						.push(entry.th32ProcessID);

					if Process32NextW(snapshot.0, &raw mut entry) == 0 {
						break;
					}
				}
			}
		}

		tree
	}

	/// All descendants of `pid` as (number, start time), parents before children.
	///
	/// Empty when `pid` cannot be read, or when `started` is given and `pid` is
	/// now another process.
	pub fn descendant_processes(pid: i32, started: Option<u64>) -> Vec<(u32, u64)> {
		let Some(root) = open(pid as u32) else {
			return Vec::new();
		};
		if started.is_some_and(|started| started != root.started) {
			return Vec::new();
		}
		// The table is read after the root was opened.
		descendants::collect(root, &build_process_tree(), open)
	}

	/// Collect all descendant PIDs of `pid` into `pids`.
	pub fn collect_descendants(pid: i32, pids: &mut Vec<i32>) {
		pids.extend(
			descendant_processes(pid, None)
				.into_iter()
				.map(|(pid, _)| pid as i32),
		);
	}

	/// Start time of `pid`, or `None` when it cannot be read.
	pub fn process_started(pid: i32) -> Option<u64> {
		OwnedHandle::open_process(pid as u32, PROCESS_QUERY_LIMITED_INFORMATION)?.started()
	}

	/// Terminate `pid`, but only when it is still the process that started at
	/// `started`. Check and end use the same handle.
	/// Returns true when the process is terminated.
	pub fn terminate_process(pid: i32, started: u64) -> bool {
		let access = PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION;
		let Some(handle) = OwnedHandle::open_process(pid as u32, access) else {
			return false;
		};
		// SAFETY: the handle is open and has the right to terminate.
		handle.started() == Some(started) && unsafe { TerminateProcess(handle.0, 1) } != 0
	}

	/// Terminate `pid` and its descendants, deepest first.
	/// Returns the number of terminated processes.
	pub fn kill_tree(pid: i32) -> u32 {
		let Some(started) = process_started(pid) else {
			return 0;
		};
		let mut killed = 0;
		for (child, child_started) in descendant_processes(pid, Some(started)).into_iter().rev() {
			killed += u32::from(terminate_process(child as i32, child_started));
		}
		killed + u32::from(terminate_process(pid, started))
	}

	/// Process groups are not exposed on Windows.
	/// Always returns `None`.
	pub const fn process_group_id(_pid: i32) -> Option<i32> {
		None
	}

	/// Process groups are not exposed on Windows.
	/// Always returns `false`.
	pub const fn kill_process_group(_pgid: i32, _signal: i32) -> bool {
		false
	}
}

/// Kill a process tree (the process and all its descendants).
///
/// Arguments: `pid` is the root process and `signal` is the kill signal.
/// Kills children first (bottom-up) to prevent orphan re-parenting issues.
/// Returns the number of processes successfully killed.
#[cfg(not(target_os = "windows"))]
#[napi]
pub fn kill_tree(pid: i32, signal: i32) -> u32 {
	let mut descendants = Vec::new();
	platform::collect_descendants(pid, &mut descendants);

	let mut killed = 0u32;

	// Kill children first (deepest first by reversing the DFS order)
	for &child_pid in descendants.iter().rev() {
		if platform::kill_pid(child_pid, signal) {
			killed += 1;
		}
	}

	// Kill the root process last
	if platform::kill_pid(pid, signal) {
		killed += 1;
	}

	killed
}

/// Kill a process tree (the process and all its descendants).
///
/// Windows ignores `signal`. Kills children first, and each process only while
/// it is still the one that was listed.
/// Returns the number of processes successfully killed.
#[cfg(target_os = "windows")]
#[napi]
pub fn kill_tree(pid: i32, _signal: i32) -> u32 {
	platform::kill_tree(pid)
}

/// A process and the time it started. Windows gives a number to a new process
/// after the old one has ended; number and start time together name one process.
#[cfg(target_os = "windows")]
#[napi(object)]
pub struct DescendantProcess {
	pub pid:        i32,
	/// 100 ns steps since 1601, as text because it does not fit a JS number.
	pub start_time: String,
}

/// List all descendants of `pid` with their start times, parents before
/// children. Windows only.
///
/// Returns an empty array when `pid` cannot be read, or when `start_time` is
/// given and `pid` is now another process.
#[cfg(target_os = "windows")]
#[napi]
pub fn list_descendant_processes(pid: i32, start_time: Option<String>) -> Vec<DescendantProcess> {
	let started = match start_time.map(|text| text.parse::<u64>()) {
		None => None,
		Some(Ok(started)) => Some(started),
		Some(Err(_)) => return Vec::new(),
	};
	platform::descendant_processes(pid, started)
		.into_iter()
		.map(|(pid, started)| DescendantProcess { pid: pid as i32, start_time: started.to_string() })
		.collect()
}

/// Start time of `pid`, or `null` when it cannot be read. Windows only.
#[cfg(target_os = "windows")]
#[napi]
pub fn process_start_time(pid: i32) -> Option<String> {
	platform::process_started(pid).map(|started| started.to_string())
}

/// Terminate `pid`, but only when it is still the process that started at
/// `start_time`. Windows only.
/// Returns true when the process is terminated.
#[cfg(target_os = "windows")]
#[napi]
pub fn terminate_process(pid: i32, start_time: String) -> bool {
	start_time
		.parse()
		.is_ok_and(|started| platform::terminate_process(pid, started))
}

/// List all descendant PIDs of `pid`.
///
/// Returns an empty array if the process has no children or doesn't exist.
#[napi]
pub fn list_descendants(pid: i32) -> Vec<i32> {
	let mut descendants = Vec::new();
	platform::collect_descendants(pid, &mut descendants);
	descendants
}

/// Get the process group id for `pid`.
/// Returns `null` when the process is missing or unsupported on the platform.
#[napi]
pub fn process_group_id(pid: i32) -> Option<i32> {
	platform::process_group_id(pid)
}

/// Kill an entire process group.
///
/// Sends `signal` to all processes in the group identified by `pgid`.
/// Returns true when the signal is delivered successfully.
/// Returns false on Windows (process groups not supported).
#[napi]
pub fn kill_process_group(pgid: i32, signal: i32) -> bool {
	platform::kill_process_group(pgid, signal)
}

#[cfg(test)]
mod tests {
	use std::{cell::Cell, collections::HashMap};

	use super::descendants::{Process, collect};

	/// A made-up process table: number, parent number, start time. No start time
	/// means that the process cannot be read.
	fn descendants_in(table: &[(u32, u32, Option<u64>)], root: u32) -> Vec<u32> {
		let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
		for &(pid, parent, _) in table {
			children.entry(parent).or_default().push(pid);
		}
		let open = |pid: u32| {
			let &(pid, parent, started) = table.iter().find(|entry| entry.0 == pid)?;
			Some(Process { pid, parent, started: started?, _keep_open: () })
		};
		let Some(root) = open(root) else {
			return Vec::new();
		};
		collect(root, &children, open)
			.into_iter()
			.map(|(pid, _)| pid)
			.collect()
	}

	#[test]
	fn lists_children_and_grandchildren_with_parents_first() {
		let table = [
			(10, 1, Some(100)),
			(20, 10, Some(110)),
			(30, 20, Some(120)),
			(21, 10, Some(130)),
			(99, 1, Some(100)),
		];
		assert_eq!(descendants_in(&table, 10), [20, 30, 21]);
	}

	#[test]
	fn leaves_out_a_process_that_is_older_than_the_process_with_its_parent_number() {
		// 50 and 51 were there before 10 got the number of their former parent.
		let table = [(10, 1, Some(100)), (50, 10, Some(40)), (51, 50, Some(200)), (20, 10, Some(110))];
		assert_eq!(descendants_in(&table, 10), [20]);
	}

	#[test]
	fn leaves_out_an_older_process_below_a_child_too() {
		let table = [(10, 1, Some(100)), (20, 10, Some(110)), (50, 20, Some(105))];
		assert_eq!(descendants_in(&table, 10), [20]);
	}

	#[test]
	fn ends_when_parent_numbers_form_a_loop() {
		// 1 names 30 as parent: a reused number closes the circle.
		let older = [(1, 30, Some(50)), (10, 1, Some(100)), (20, 10, Some(110)), (30, 20, Some(120))];
		assert_eq!(descendants_in(&older, 10), [20, 30]);
		// Even with equal times no number is visited twice.
		let equal = [(1, 30, Some(100)), (10, 1, Some(100)), (20, 10, Some(100)), (30, 20, Some(100))];
		assert_eq!(descendants_in(&equal, 10), [20, 30, 1]);
		assert_eq!(descendants_in(&[(7, 7, Some(1))], 7), [0u32; 0]);
	}

	#[test]
	fn counts_a_child_that_started_at_the_same_time_as_its_parent() {
		let table = [(10, 1, Some(100)), (20, 10, Some(100))];
		assert_eq!(descendants_in(&table, 10), [20]);
	}

	#[test]
	fn does_not_guess_about_a_grandchild_whose_parent_has_ended() {
		let table = [(10, 1, Some(100)), (30, 20, Some(120)), (21, 10, Some(130))];
		assert_eq!(descendants_in(&table, 10), [21]);
	}

	#[test]
	fn leaves_out_a_process_without_readable_start_time_and_everything_below_it() {
		let table = [(10, 1, Some(100)), (20, 10, None), (30, 20, Some(120)), (21, 10, Some(130))];
		assert_eq!(descendants_in(&table, 10), [21]);
		assert_eq!(descendants_in(&[(10, 1, None), (20, 10, Some(110))], 10), [0u32; 0]);
	}

	#[test]
	fn leaves_out_a_number_that_got_another_parent_after_the_table_was_read() {
		let children = HashMap::from([(10, vec![20])]);
		let root = Process { pid: 10, parent: 1, started: 100, _keep_open: () };
		let open = |pid| Some(Process { pid, parent: 77, started: 200, _keep_open: () });
		assert_eq!(collect(root, &children, open), [(0u32, 0u64); 0]);
	}

	#[test]
	fn keeps_every_parent_open_during_the_walk_and_closes_all_afterwards() {
		struct Open<'a>(&'a Cell<usize>);
		impl Drop for Open<'_> {
			fn drop(&mut self) {
				self.0.set(self.0.get() - 1);
			}
		}
		let count = Cell::new(0);
		let most = Cell::new(0);
		let open = |pid: u32, parent: u32, started: u64| {
			count.set(count.get() + 1);
			most.set(most.get().max(count.get()));
			Process { pid, parent, started, _keep_open: Open(&count) }
		};
		// A chain of 500, and one older process below its end.
		let children = (1..=500).map(|pid| (pid, vec![pid + 1])).collect();
		let found = collect(open(1, 0, 1), &children, |pid| {
			Some(open(pid, pid - 1, if pid == 501 { 0 } else { u64::from(pid) }))
		});
		assert_eq!(found.len(), 499);
		assert_eq!((most.get(), count.get()), (501, 0));
	}

	#[cfg(target_os = "windows")]
	mod windows {
		use std::process::{Child, Command, Stdio};

		use super::super::{kill_tree, list_descendant_processes, platform, process_start_time};

		fn ping() -> Child {
			Command::new("ping")
				.args(["-n", "60", "127.0.0.1"])
				.stdout(Stdio::null())
				.spawn()
				.unwrap()
		}

		#[test]
		fn lists_and_ends_only_the_process_with_the_same_start_time() {
			let own = std::process::id() as i32;
			let mut child = ping();
			let pid = child.id() as i32;
			let started = platform::process_started(pid).unwrap();
			assert!(platform::descendant_processes(own, None).contains(&(pid as u32, started)));
			let other_time = Some((platform::process_started(own).unwrap() + 1).to_string());
			assert!(list_descendant_processes(own, other_time).is_empty());
			assert!(list_descendant_processes(own, Some("no number".into())).is_empty());

			assert!(!platform::terminate_process(pid, started + 1));
			assert!(child.try_wait().unwrap().is_none(), "still running");
			assert!(platform::terminate_process(pid, started));
			assert_eq!(child.wait().unwrap().code(), Some(1));
		}

		#[test]
		fn kill_tree_ends_the_process() {
			let mut child = ping();
			assert!(kill_tree(child.id() as i32, 9) >= 1);
			assert_eq!(child.wait().unwrap().code(), Some(1));
		}

		#[test]
		fn numbers_that_cannot_be_opened_have_no_descendants() {
			// Process 0 is its own parent.
			assert!(list_descendant_processes(0, None).is_empty());
			assert!(process_start_time(0).is_none());
			assert_eq!(kill_tree(0, 9), 0);
		}
	}
}
