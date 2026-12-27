import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'

// A test that needs its own home folder sets HOME, which os.homedir() reads
// everywhere but on Windows: there it reads USERPROFILE. So on Windows a test's
// change to HOME changes USERPROFILE with it, and the two AppData folders in it.
if (process.platform === 'win32') {
  const { APPDATA, LOCALAPPDATA } = process.env
  process.env = new Proxy(process.env, {
    set(env, key, value) {
      env[key] = value
      if (key === 'HOME') {
        env.USERPROFILE = value
        env.APPDATA = `${value}\\AppData\\Roaming`
        env.LOCALAPPDATA = `${value}\\AppData\\Local`
      }
      return true
    },
    deleteProperty(env, key) {
      if (key === 'HOME') {
        delete env.USERPROFILE
        Object.assign(env, { APPDATA, LOCALAPPDATA })
      }
      return delete env[key]
    },
  })
  // TEMP can hold a short name (C:\Users\RUNNER~1\...), which the code under
  // test may spell out: one spelling, so paths compare equal.
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = realpathSync.native(tmpdir())
}
