// Where this build is on disk.
//
// Not __dirname: the bundler replaces that with the directory the source file was in, which is not where
// the bundle ends up. Electron's own app path is the folder it was started from (build/windows while
// developing, the app's resources once packaged).

import { app } from 'electron'
import { join } from 'node:path'

/** The folder holding main.cjs, preload.cjs, hud.html and hud.js. */
export const HERE: string = app.getAppPath()
/** The repo, or an installed app's resources: HERE is build/windows inside it. */
export const ROOT: string = join(HERE, '..', '..')
