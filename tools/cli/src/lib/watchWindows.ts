/**
 * watchWindows.ts — what starts the watcher (systemWatch.ts) on Windows, and
 * keeps it running, for the gates only an administrator can change.
 *
 * Windows has no process that is one user's to the files and another's to the
 * rest of the system. This program runs as the system itself, touches none of
 * the user's files, and starts the watcher with a copy of the user's own
 * rights but an access list that lets no program of the user's stop it.
 *
 * It also keeps one key of the user's registry: what `cmd` runs before each
 * command, which can end it there, so that a hook never starts.
 *
 * @module
 */

/**
 * `keep.exe <user> <log> <AutoRun> NAME=VALUE... -- program argument...`, and
 * `keep.exe release <user>` to give the key back. C# 5: see lockWindows.ts.
 */
export const KEEPER = String.raw`
using System; using System.Collections.Generic; using System.ComponentModel; using System.Diagnostics; using System.IO; using System.Linq;
using System.Runtime.InteropServices; using System.Security.AccessControl; using System.Security.Principal; using System.Text; using System.Threading;
using Microsoft.Win32;
static class Keep {
  [DllImport("kernel32", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32")] static extern uint ResumeThread(IntPtr h);
  [DllImport("kernel32")] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr sa, string name);
  [DllImport("kernel32", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int what, byte[] info, int size);
  [DllImport("kernel32", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("advapi32", SetLastError = true)] static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr token);
  [DllImport("advapi32", SetLastError = true)] static extern bool DuplicateTokenEx(IntPtr token, uint access, IntPtr sa, int level, int type, out IntPtr copy);
  [DllImport("advapi32", SetLastError = true)] static extern bool SetKernelObjectSecurity(IntPtr h, int what, IntPtr sd);
  [DllImport("advapi32")] static extern bool IsTokenRestricted(IntPtr token);
  [DllImport("advapi32", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int what, IntPtr buf, int size, out int need);
  [DllImport("advapi32", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int what, ref IntPtr acl, int size);
  [DllImport("advapi32", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool LookupPrivilegeValueW(string system, string name, out long id);
  [DllImport("advapi32", SetLastError = true)] static extern bool AdjustTokenPrivileges(IntPtr token, bool none, ref Privilege to, int size, IntPtr was, IntPtr need);
  [DllImport("advapi32", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessAsUserW(IntPtr token, string exe, StringBuilder line, ref Attributes psa, ref Attributes tsa, bool inherit, uint flags, string env, string dir, ref Start start, out Started started);
  [DllImport("advapi32", CharSet = CharSet.Unicode)] static extern int RegCreateKeyExW(IntPtr root, string name, int zero, string type, uint options, uint access, IntPtr sa, out IntPtr key, out uint made);
  [DllImport("advapi32", CharSet = CharSet.Unicode)] static extern int RegOpenKeyExW(IntPtr root, string name, uint options, uint access, out IntPtr key);
  [DllImport("advapi32", CharSet = CharSet.Unicode)] static extern int RegDeleteValueW(IntPtr key, string name);
  [DllImport("advapi32")] static extern int RegGetKeySecurity(IntPtr key, int what, byte[] sd, ref int size);
  [DllImport("advapi32")] static extern int RegSetKeySecurity(IntPtr key, uint what, byte[] sd);
  [DllImport("advapi32")] static extern int RegCloseKey(IntPtr key);
  [DllImport("ntdll")] static extern int NtQueryKey(IntPtr key, int what, byte[] buf, int size, out int need);
  [DllImport("ntdll")] static extern int NtDeleteKey(IntPtr key);

  [StructLayout(LayoutKind.Sequential, Pack = 4)] struct Privilege { public int Count; public long Id; public int On; }
  [StructLayout(LayoutKind.Sequential)] struct Attributes { public int Size; public IntPtr Descriptor; public bool Inherit; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Start {
    public int Size; string a; public string Desktop; string c; int d, e, f, g, h, i, j; public int Flags; short k, l; IntPtr m; public IntPtr In, Out, Err;
  }
  struct Started { public IntPtr Process, Thread; public int Pid, Tid; }

  static readonly IntPtr Users = new IntPtr(unchecked((int)0x80000003));
  static readonly string[] Parts = { "Software", "Microsoft", "Command Processor" };
  static SecurityIdentifier user;
  static string log, ours;

  /** The log, which the watcher writes to as well, begun anew at a megabyte. */
  static FileStream Log() {
    var to = new FileStream(log, FileMode.OpenOrCreate, FileAccess.Write, FileShare.ReadWrite | FileShare.Inheritable);
    if (to.Length > 1 << 20) to.SetLength(0);
    to.Seek(0, SeekOrigin.End);
    return to;
  }

  static void Say(string text) {
    var bytes = Encoding.UTF8.GetBytes(DateTime.Now.ToString("s") + " " + text + "\r\n");
    using (var to = Log()) to.Write(bytes, 0, bytes.Length);
  }

  static void Enable(string name) {
    IntPtr token;
    var to = new Privilege { Count = 1, On = 2 };
    if (!OpenProcessToken(GetCurrentProcess(), 0x28, out token) || !LookupPrivilegeValueW(null, name, out to.Id) || !AdjustTokenPrivileges(token, false, ref to, 0, IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception();
    CloseHandle(token);
  }

  static byte[] Bytes(string sddl) {
    var sd = new RawSecurityDescriptor(sddl);
    var bytes = new byte[sd.BinaryLength];
    sd.GetBinaryForm(bytes, 0);
    return bytes;
  }

  static IntPtr Copy(byte[] bytes) {
    IntPtr p = Marshal.AllocHGlobal(bytes.Length);
    Marshal.Copy(bytes, 0, p, bytes.Length);
    return p;
  }

  /** For something the system and administrators own, of which the user gets no more than "rights". */
  static Attributes For(string rights) {
    return new Attributes { Size = Marshal.SizeOf(typeof(Attributes)), Descriptor = Copy(Bytes("O:SYG:SYD:(A;;GA;;;SY)(A;;GA;;;BA)(A;;" + rights + ";;;" + user + ")")) };
  }

  static IntPtr Info(IntPtr token, int what) {
    int need;
    GetTokenInformation(token, what, IntPtr.Zero, 0, out need);
    IntPtr buf = Marshal.AllocHGlobal(Math.Max(need, 8));
    if (GetTokenInformation(token, what, buf, need, out need)) return buf;
    Marshal.FreeHGlobal(buf);
    return IntPtr.Zero;
  }

  /** Whether the token is what the user has when they sign in, not one a program gave away part of. */
  static bool Whole(IntPtr token) {
    IntPtr label = Info(token, 25);
    if (label == IntPtr.Zero) return false;
    var level = new SecurityIdentifier(Marshal.ReadIntPtr(label)).Value;
    Marshal.FreeHGlobal(label);
    return !IsTokenRestricted(token) && int.Parse(level.Substring(level.LastIndexOf('-') + 1)) >= 0x2000;
  }

  static DateTime Began(Process p) {
    try { return p.StartTime; } catch (Exception) { return DateTime.MaxValue; }
  }

  /** The rights of the user's oldest program, without an administrator's where the user has those too; zero while there is none. */
  static IntPtr Token() {
    foreach (var p in Process.GetProcesses().OrderBy(Began)) {
      IntPtr process = OpenProcess(0x1000, false, p.Id), token = IntPtr.Zero, copy = IntPtr.Zero;
      if (process == IntPtr.Zero) continue;
      try {
        if (!OpenProcessToken(process, 10, out token)) continue;
        IntPtr who = Info(token, 1);
        bool theirs = who != IntPtr.Zero && new SecurityIdentifier(Marshal.ReadIntPtr(who)) == user;
        Marshal.FreeHGlobal(who);
        if (!theirs || !Whole(token)) continue;
        IntPtr kind = Info(token, 18), pair = IntPtr.Zero;
        if (kind != IntPtr.Zero && Marshal.ReadInt32(kind) == 2) pair = Info(token, 19);
        Marshal.FreeHGlobal(kind);
        if (pair != IntPtr.Zero) {
          CloseHandle(token);
          token = Marshal.ReadIntPtr(pair);
          Marshal.FreeHGlobal(pair);
        }
        if (DuplicateTokenEx(token, 0x2000000, IntPtr.Zero, 2, 1, out copy)) return copy;
      } finally {
        if (token != IntPtr.Zero) CloseHandle(token);
        CloseHandle(process);
      }
    }
    return IntPtr.Zero;
  }

  static string RealName(IntPtr key) {
    var buf = new byte[2048];
    int need;
    return NtQueryKey(key, 3, buf, buf.Length, out need) == 0 ? Encoding.Unicode.GetString(buf, 4, BitConverter.ToInt32(buf, 0)) : "";
  }

  static string ListOf(IntPtr key) {
    var sd = new byte[65536];
    int size = sd.Length;
    return RegGetKeySecurity(key, 4, sd, ref size) == 0 ? new RawSecurityDescriptor(sd, 0).GetSddlForm(AccessControlSections.Access) : "";
  }

  /** Lets the user only read the key, and takes out an AutoRun that was not there when the gates were installed. */
  static void Hold(string allowed) {
    var path = user.Value;
    IntPtr key = IntPtr.Zero;
    uint made;
    foreach (var part in Parts) {
      path += "\\" + part;
      if (key != IntPtr.Zero) RegCloseKey(key);
      // With the right to restore a backup, whatever the key's own list says.
      if (RegCreateKeyExW(Users, path, 0, null, 4, 0, IntPtr.Zero, out key, out made) != 0) return;
      if (RealName(key).Equals("\\REGISTRY\\USER\\" + path, StringComparison.OrdinalIgnoreCase)) continue;
      // A link to another key: nothing of Windows's own is one here.
      RegCloseKey(key);
      if (RegOpenKeyExW(Users, path, 12, 0x10000, out key) == 0) {
        Say("removed a link at " + path + ": " + NtDeleteKey(key));
        RegCloseKey(key);
      }
      return;
    }
    if (ours == null || ListOf(key) != ours) {
      int failed = RegSetKeySecurity(key, 0x80000004, Bytes("D:P(A;CI;KA;;;SY)(A;CI;KA;;;BA)(A;CI;KR;;;OW)(A;CI;KR;;;" + user + ")"));
      if (failed != 0) Say("cannot keep " + path + ": " + failed);
      ours = ListOf(key);
      using (var read = Registry.Users.OpenSubKey(path)) {
        var now = read == null ? null : read.GetValue("AutoRun", null, RegistryValueOptions.DoNotExpandEnvironmentNames) as string;
        if (now != null && now != allowed) Say("removed what cmd was to run first: " + RegDeleteValueW(key, "AutoRun"));
      }
    }
    RegCloseKey(key);
  }

  static void Release() {
    var path = user.Value + "\\" + string.Join("\\", Parts);
    using (var key = Registry.Users.OpenSubKey(path, RegistryKeyPermissionCheck.ReadWriteSubTree, RegistryRights.FullControl)) {
      if (key == null) return;
      var inherited = new RegistrySecurity();
      inherited.SetAccessRuleProtection(false, false);
      key.SetAccessControl(inherited);
      if (key.ValueCount + key.SubKeyCount > 0) return;
    }
    Registry.Users.DeleteSubKey(path);
  }

  static void Run(IntPtr token, IntPtr job, string line, string env, string allowed) {
    // Of what the watcher makes: to the system and administrators everything, to the user reading alone. icacls, which it
    // starts, reads its own rights as it starts.
    var acl = new RawSecurityDescriptor("D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GR;;;OW)(A;;GR;;;" + user + ")").DiscretionaryAcl;
    var bytes = new byte[acl.BinaryLength];
    acl.GetBinaryForm(bytes, 0);
    IntPtr p = Copy(bytes);
    var all = For("0x1000");
    Started it;
    try {
      if (!SetTokenInformation(token, 6, ref p, IntPtr.Size)) throw new Win32Exception();
      using (var nothing = new FileStream(log + ".in", FileMode.Create, FileAccess.Read | FileAccess.Write, FileShare.ReadWrite | FileShare.Inheritable))
      using (var to = Log()) {
        IntPtr h = to.SafeFileHandle.DangerousGetHandle();
        var start = new Start { Size = Marshal.SizeOf(typeof(Start)), Desktop = "", Flags = 0x100, In = nothing.SafeFileHandle.DangerousGetHandle(), Out = h, Err = h };
        // Suspended, without a console, with a Unicode environment.
        if (!CreateProcessAsUserW(token, null, new StringBuilder(line), ref all, ref all, true, 0x40C, env, AppDomain.CurrentDomain.BaseDirectory, ref start, out it)) throw new Win32Exception();
      }
    } finally {
      Marshal.FreeHGlobal(p);
      Marshal.FreeHGlobal(all.Descriptor);
    }
    // Node.js reads its own token as it starts, which the list above would refuse it.
    IntPtr own;
    var query = For("0x20008");
    bool ready = AssignProcessToJobObject(job, it.Process) && OpenProcessToken(it.Process, 0x40000, out own) && SetKernelObjectSecurity(own, 4, query.Descriptor) && CloseHandle(own);
    Marshal.FreeHGlobal(query.Descriptor);
    if (!ready) TerminateProcess(it.Process, 1);
    ResumeThread(it.Thread);
    CloseHandle(it.Thread);
    while (WaitForSingleObject(it.Process, 5000) == 258) Hold(allowed);
    uint code;
    GetExitCodeProcess(it.Process, out code);
    CloseHandle(it.Process);
    Say("the watcher ended with " + code);
  }

  static int Main(string[] args) {
    if (args[0] == "release") {
      user = new SecurityIdentifier(args[1]);
      Release();
      return 0;
    }
    user = new SecurityIdentifier(args[0]);
    log = args[1];
    Enable("SeBackupPrivilege");
    Enable("SeRestorePrivilege");
    int at = Array.IndexOf(args, "--");
    var env = string.Join("\0", args.Skip(3).Take(at - 3).OrderBy(v => v, StringComparer.OrdinalIgnoreCase)) + "\0\0";
    var line = string.Join(" ", args.Skip(at + 1).Select(a => "\"" + a + "\""));
    // The watcher ends with this program.
    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    var limits = new byte[IntPtr.Size == 8 ? 144 : 112];
    BitConverter.GetBytes(0x2000).CopyTo(limits, 16);
    if (!SetInformationJobObject(job, 9, limits, limits.Length)) throw new Win32Exception();
    for (;; Thread.Sleep(5000)) {
      IntPtr token = Token();
      if (token == IntPtr.Zero) continue;
      try {
        Hold(args[2]);
        Run(token, job, line, env, args[2]);
      } catch (Exception e) { Say(e.ToString()); }
      CloseHandle(token);
    }
  }
}
`
