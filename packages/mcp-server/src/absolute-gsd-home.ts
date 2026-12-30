import { resolve } from 'node:path';

// cli.ts imports this first: the workflow tools can change the working folder of this process.
if (process.env.GSD_HOME) process.env.GSD_HOME = resolve(process.env.GSD_HOME);
