/**
 * lockWindows.ts — the lock of lockGates.ts on Windows, which has no program
 * that keeps files from one agent. A process of our own holds them instead,
 * from everybody, until the agent and all it started have ended:
 *
 * - each file open without leave to write or delete, which the system then
 *   refuses to every program, an administrator's too;
 * - with a refusal in its access list for this logon session, since a file that
 *   is held can still be made unreadable. In any other session the refusal
 *   means nothing, so a computer that stops leaves nobody locked out.
 *
 * The process is built here by the C# compiler every Windows has. It starts
 * itself a second time with an access list that lets no program of the user's
 * stop it, and that one holds the files. The agent runs in a job of the
 * holder's, so that ending this process, the first holder or a program between
 * them releases nothing.
 *
 * @module
 */

import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, toNamespacedPath } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

/** C# 5, which is what the compiler in Windows knows. */
const HOLDER = String.raw`
using System; using System.Collections.Generic; using System.ComponentModel; using System.Diagnostics; using System.IO; using System.Linq;
using System.Runtime.InteropServices; using System.Security; using System.Security.AccessControl; using System.Security.Principal; using System.Text; using System.Threading;
using Microsoft.Win32;
static class Hold {
  [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint how, uint flags, IntPtr t);
  [DllImport("kernel32", SetLastError = true)] static extern bool LockFileEx(IntPtr h, uint flags, uint zero, uint low, uint high, ref NativeOverlapped at);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessW(string exe, StringBuilder line, IntPtr psa, IntPtr tsa, bool inherit, uint flags, IntPtr env, string dir, ref Start start, out Started started);
  [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr sa, string name);
  [DllImport("kernel32", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int what, IntPtr buf, int size, IntPtr got);
  [DllImport("advapi32", SetLastError = true)] static extern bool GetKernelObjectSecurity(IntPtr h, int what, byte[] sd, int size, out int need);
  [DllImport("advapi32", SetLastError = true)] static extern bool SetKernelObjectSecurity(IntPtr h, int what, byte[] sd);
  [DllImport("advapi32", SetLastError = true)] static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr token);
  [DllImport("advapi32", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int what, IntPtr buf, int size, out int need);
  [DllImport("advapi32", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int what, ref IntPtr acl, int size);

  static readonly IntPtr None = new IntPtr(-1);
  static readonly SecurityIdentifier Owner = new SecurityIdentifier("S-1-3-4");
  const int DACL = 4;
  static volatile bool ended;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Start {
    public int Size; string a, b, c; int d, e, f, g, h, i, j; public int Flags; short k, l; IntPtr m; public IntPtr In, Out, Err;
  }
  struct Started { public IntPtr Process, Thread; public int Pid, Tid; }

  class Item { public string Kind; public string Name; public IntPtr Handle = None; public RegistryKey Key; public bool Made; public byte[] Before; }

  static IntPtr Token() {
    IntPtr token;
    if (!OpenProcessToken(GetCurrentProcess(), 0x88, out token)) throw new Win32Exception();
    return token;
  }

  static SecurityIdentifier Session() {
    int need;
    GetTokenInformation(Token(), 28, IntPtr.Zero, 0, out need);
    IntPtr buf = Marshal.AllocHGlobal(need);
    if (!GetTokenInformation(Token(), 28, buf, need, out need)) throw new Win32Exception();
    return new SecurityIdentifier(Marshal.ReadIntPtr(buf, IntPtr.Size));
  }

  /** What this process starts from now on, only the system and administrators may touch. */
  static void Guard() {
    var user = WindowsIdentity.GetCurrent().User.Value;
    var acl = new RawSecurityDescriptor("D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x121000;;;OW)(A;;0x121000;;;" + user + ")").DiscretionaryAcl;
    var bytes = new byte[acl.BinaryLength];
    acl.GetBinaryForm(bytes, 0);
    IntPtr p = Marshal.AllocHGlobal(bytes.Length);
    Marshal.Copy(bytes, 0, p, bytes.Length);
    if (!SetTokenInformation(Token(), 6, ref p, IntPtr.Size)) throw new Win32Exception();
  }

  static bool Ours(GenericAce ace) {
    var known = ace as KnownAce;
    return known != null && (known.SecurityIdentifier == Owner || (ace.AceType == AceType.AccessDenied && known.SecurityIdentifier.Value.StartsWith("S-1-5-5-")));
  }

  static void Save(IntPtr h, byte[] sd) {
    if (!SetKernelObjectSecurity(h, DACL, sd)) throw new Win32Exception();
  }

  /** Refuses this session what is in "mask" on the open h, and returns the access list it had. */
  static byte[] Refuse(IntPtr h, SecurityIdentifier session, int mask) {
    int need;
    GetKernelObjectSecurity(h, DACL, null, 0, out need);
    var raw = new byte[need];
    if (!GetKernelObjectSecurity(h, DACL, raw, need, out need)) throw new Win32Exception();
    var sd = new RawSecurityDescriptor(raw, 0);
    // Without a list, everybody may do everything.
    var acl = sd.DiscretionaryAcl;
    if (acl == null) (acl = new RawAcl(2, 1)).InsertAce(0, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, 0x1F01FF, new SecurityIdentifier("S-1-1-0"), false, null));
    // Left by a holder that did not end as it should.
    for (int i = acl.Count - 1; i >= 0; i--) if (Ours(acl[i])) acl.RemoveAce(i);
    var flags = sd.ControlFlags | ControlFlags.DiscretionaryAclPresent;
    if ((flags & ControlFlags.DiscretionaryAclAutoInherited) != 0) flags |= ControlFlags.DiscretionaryAclAutoInheritRequired;
    sd.SetFlags(flags);
    sd.DiscretionaryAcl = acl;
    var before = new byte[sd.BinaryLength];
    sd.GetBinaryForm(before, 0);
    acl.InsertAce(0, new CommonAce(AceFlags.None, AceQualifier.AccessDenied, mask, session, false, null));
    // With an entry of its own, the owner may no longer change the list whatever it says.
    acl.InsertAce(1, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, 0x1F01FF, Owner, false, null));
    var after = new byte[sd.BinaryLength];
    sd.GetBinaryForm(after, 0);
    Save(h, after);
    return before;
  }

  /** Holds the item. False when another holder has its access list, which is then for later. */
  static bool Take(Item item, SecurityIdentifier session) {
    if (item.Kind == "key") {
      try {
        if (Registry.CurrentUser.OpenSubKey(item.Name) == null) { Registry.CurrentUser.CreateSubKey(item.Name).Close(); item.Made = true; }
        item.Key = Registry.CurrentUser.OpenSubKey(item.Name, RegistryKeyPermissionCheck.ReadWriteSubTree, RegistryRights.ReadPermissions | RegistryRights.ChangePermissions);
      } catch (SecurityException) { return false; }
      // Set a value, add a key or a link.
      item.Before = Refuse(item.Key.Handle.DangerousGetHandle(), session, 0xD0026);
      return true;
    }
    // The folder of a held file may get other files, but not a new name.
    bool above = item.Kind == "above";
    uint share = above ? 3u : 1u;
    // The name itself, not what a link leads to; a folder too.
    const uint flags = 0x02200000;
    IntPtr h = CreateFileW(item.Name, 0x80060000, share, IntPtr.Zero, 3, flags, IntPtr.Zero);
    bool listed = h != None;
    if (!listed) {
      if (item.Handle != None) return false;
      h = CreateFileW(item.Name, 0x80000000, share, IntPtr.Zero, 3, flags, IntPtr.Zero);
      // This user may not read the folder, so may not move it either.
      if (h == None && above) return true;
      if (h == None) throw new Win32Exception();
    }
    var start = new NativeOverlapped();
    // Shared, for the whole file: nobody can take a part of it for themself, which would keep others from reading it.
    if (item.Kind == "file" && !LockFileEx(h, 1, 0, uint.MaxValue, uint.MaxValue, ref start)) throw new Win32Exception();
    if (item.Handle != None) CloseHandle(item.Handle);
    item.Handle = h;
    // Write, append, attributes, delete (what is in it too), access list and owner.
    if (listed) item.Before = Refuse(h, session, above ? 0xD0000 : 0xD0156);
    // Who may not change the list of a folder above has no use for the refusal.
    return listed || above;
  }

  static void Release(Item item) {
    if (item.Before == null) return;
    try { Save(item.Key != null ? item.Key.Handle.DangerousGetHandle() : item.Handle, item.Before); } catch (Win32Exception) { }
    if (item.Made) try { Registry.CurrentUser.DeleteSubKey(item.Name); } catch (Exception) { }
  }

  static List<int> Running(IntPtr job) {
    const int max = 4096;
    IntPtr buf = Marshal.AllocHGlobal(8 + max * IntPtr.Size);
    try {
      if (!QueryInformationJobObject(job, 3, buf, 8 + max * IntPtr.Size, IntPtr.Zero)) throw new Win32Exception();
      var pids = new List<int>();
      for (int i = 0, n = Marshal.ReadInt32(buf, 4); i < n; i++) pids.Add((int)(long)Marshal.ReadIntPtr(buf, 8 + i * IntPtr.Size));
      return pids;
    } finally { Marshal.FreeHGlobal(buf); }
  }

  static string Name(int pid) {
    try { return Process.GetProcessById(pid).ProcessName + " (" + pid + ")"; } catch (Exception) { return "" + pid; }
  }

  static void Main(string[] args) {
    if (args.Length == 0) {
      // The second may not even ask who it runs as.
      var line = new StringBuilder("hold " + Session().Value);
      Guard();
      var start = new Start { Size = Marshal.SizeOf(typeof(Start)), Flags = 0x100, In = GetStdHandle(-10), Out = GetStdHandle(-11), Err = GetStdHandle(-12) };
      Started started;
      // Without a console: whoever shares one with a program can have it ended.
      if (!CreateProcessW(typeof(Hold).Assembly.Location, line, IntPtr.Zero, IntPtr.Zero, true, 8, IntPtr.Zero, null, ref start, out started)) throw new Win32Exception();
      // Node.js closes the input of a process that has ended, which the second reads.
      WaitForSingleObject(started.Process, uint.MaxValue);
      return;
    }
    var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    output.AutoFlush = true;
    var items = new List<Item>();
    try {
      int parent = int.Parse(input.ReadLine());
      for (string line; (line = input.ReadLine()) != ""; ) {
        if (line == null) return;
        var at = line.IndexOf(' ');
        items.Add(new Item { Kind = line.Substring(0, at), Name = line.Substring(at + 1) });
      }
      var session = new SecurityIdentifier(args[0]);
      var later = new List<Item>();
      foreach (var item in items) {
        try { if (!Take(item, session)) later.Add(item); } catch (Win32Exception e) { throw new IOException(item.Name + ": " + e.Message); }
      }
      IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
      // Kept open, so that no other process gets its number.
      IntPtr process = OpenProcess(0x0101, false, parent);
      if (process == IntPtr.Zero || !AssignProcessToJobObject(job, process)) throw new Win32Exception();
      output.WriteLine("held");
      // Its input ends when the agent has, or the process that started it.
      new Thread(() => { try { while (input.ReadLine() != null) { } } catch (IOException) { } ended = true; }) { IsBackground = true }.Start();
      for (bool said = false; ; Thread.Sleep(200)) {
        bool last = ended;
        var left = Running(job).Where(pid => pid != parent).ToList();
        if (last && left.Count == 0) break;
        if (last && !said) {
          said = true;
          try { output.WriteLine("left " + string.Join(", ", left.Select(Name))); } catch (IOException) { }
        }
        // shortcut: when the first of two agents in one project ends, its files can be made unreadable, not changed,
        // until this has seen it; hand its access lists over if two at once is run often.
        later.RemoveAll(item => Take(item, session));
      }
    } catch (Exception e) {
      try { output.WriteLine(e.Message.Replace("\r\n", " ")); } catch (IOException) { }
    } finally {
      foreach (var item in items) Release(item);
    }
  }
}
`

/** `file` is a file, `folder` one that takes no other file, `link` a link itself, `above` a folder that keeps its name, `key` one of this user's in the registry. */
export type Held = [kind: 'file' | 'folder' | 'link' | 'above' | 'key', name: string]

/** The folder with everything in it, except what is under `not`. */
export async function everythingIn(folder: string, not: string): Promise<Held[]> {
  const held: Held[] = [['folder', folder]]
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const name = join(folder, entry.name)
    if (name.toLowerCase() === not.toLowerCase()) held.push(['above', name])
    else if (entry.isSymbolicLink()) held.push(['link', name])
    else held.push(...(entry.isDirectory() ? await everythingIn(name, not) : [['file', name] satisfies Held]))
  }
  return held
}

/** Makes `<name>.exe` in `dir`, and returns the environment to start it with: nothing of the user's, where a variable can have .NET load other code. */
export async function compile(source: string, dir: string, name: string): Promise<Record<'SystemRoot' | 'TEMP' | 'TMP', string>> {
  const windows = process.env.SystemRoot ?? 'C:\\Windows'
  const compiler = ['FrameworkArm64', 'Framework64', 'Framework'].map((f) => join(windows, 'Microsoft.NET', f, 'v4.0.30319', 'csc.exe')).find((f) => existsSync(f))
  if (!compiler) throw new Error(`this Windows has no C# compiler in ${join(windows, 'Microsoft.NET')}`)
  const env = { SystemRoot: windows, TEMP: dir, TMP: dir }
  await writeFile(join(dir, `${name}.cs`), source)
  await promisify(execFile)(compiler, ['/nologo', `/out:${name}.exe`, `${name}.cs`], { cwd: dir, env, windowsHide: true })
  return env
}

/**
 * Holds `items` from now until this process and all it starts from now on have
 * ended. Throws, with nothing held, where one cannot be. The function it
 * returns is called with the agent gone, and waits for what that left running.
 */
export async function hold(items: readonly Held[], waiting: (programs: string) => void): Promise<() => Promise<void>> {
  const dir = await mkdtemp(join(tmpdir(), 'intutic-hold-'))
  try {
    const env = await compile(HOLDER, dir, 'hold')
    const holder = spawn(join(dir, 'hold.exe'), [], { cwd: env.SystemRoot, env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] })
    const closed = once(holder.stdout, 'close')
    const failed = once(holder, 'error').then(([err]) => { throw err as Error })
    failed.catch(() => undefined)
    // It may have ended before it read all of it, and then says why.
    holder.stdin.on('error', () => undefined)
    holder.stdin.write([process.pid, ...items.map(([kind, name]) => `${kind} ${kind === 'key' ? name : toNamespacedPath(name)}`), '', ''].join('\n'))
    const lines = createInterface({ input: holder.stdout })
    const [said] = (await Promise.race([once(lines, 'line'), closed.then(() => ['it ended']), failed])) as [string]
    if (said !== 'held') throw new Error(said)
    lines.on('line', (line) => waiting(line.replace(/^left /, '')))
    return async () => {
      holder.stdin.end()
      await closed
      await remove(dir)
    }
  } catch (err) {
    await remove(dir)
    throw err
  }
}

/** A program that has just ended keeps its file a moment longer. */
async function remove(dir: string): Promise<void> {
  await sleep(100)
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined)
}
