import { homedir } from 'os'
import { join, resolve } from 'path'

// Before the first change of folder: a relative GSD_HOME then means one folder here and in every child process.
if (process.env.GSD_HOME) process.env.GSD_HOME = resolve(process.env.GSD_HOME)

export const appRoot = process.env.GSD_HOME || join(homedir(), '.gsd')
export const agentDir = join(appRoot, 'agent')
export const sessionsDir = join(appRoot, 'sessions')
export const authFilePath = join(agentDir, 'auth.json')
export const webPidFilePath = join(appRoot, 'web-server.pid')
export const webPreferencesPath = join(appRoot, 'web-preferences.json')
