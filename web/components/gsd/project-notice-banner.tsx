/** Says which files of the opened project its session skipped, and why. */
export function ProjectNoticeBanner({ notice }: { notice: string | undefined }) {
  if (!notice) return null
  return (
    <div
      className="border-b border-warning/20 bg-warning/10 px-4 py-2 text-xs text-warning"
      role="status"
      data-testid="project-notice-banner"
    >
      {notice}
    </div>
  )
}
