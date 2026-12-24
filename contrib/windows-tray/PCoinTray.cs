// Copyright (c) 2026 The PCoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.
//
// PCoin miner tray application for Windows.
//
// Deliberately built against the .NET Framework 4.x that ships with every
// Windows 10/11 install, so it can be compiled with the in-box csc.exe and
// deployed as a single .exe with no runtime to install. See build.bat.
//
// Design intent: whoever is using this PC must be able to see at a glance that
// mining is running, how hard, and be able to change or stop it in two clicks.
// Nothing here is hidden or silent.

using System;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.Collections.Generic;
using System.IO;
using Microsoft.Win32;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace PCoinTray
{
    static class Program
    {
        //! Read JUST the autostart flag out of pcoin-tray.cfg, without building
        //! the whole app -- this runs before anything else exists.
        //!
        //! Absent means ON, so an install predating the setting behaves exactly
        //! as it always did. An unreadable config also means ON: the failure
        //! that matters here is an app that silently will not start, and
        //! "unknown" must never become that.
        //! Was this process started by Task Scheduler rather than by a person?
        //!
        //! Needed because the PCoinMiner task's command line cannot be changed
        //! without administrator rights, so on exactly the machines that need
        //! this most, autostart does NOT pass --minimized and never will. On
        //! fleet PC DESKTOP-AKHQ7BJ the running tray's parent was `svchost`,
        //! which is the Schedule service; a person double-clicking gets
        //! `explorer`. That difference is the signal that survives when the
        //! command line cannot be touched.
        //!
        //! Returns FALSE when it cannot tell, deliberately. Wrongly declining to
        //! start is far worse than wrongly starting: it leaves someone with an
        //! app that will not open and therefore no way to change the setting
        //! back. Unknown must fall to the harmless side, and here that is "run".
        static bool LaunchedByScheduler()
        {
            try
            {
                int me = Process.GetCurrentProcess().Id;
                using (var q = new System.Management.ManagementObjectSearcher(
                           "SELECT ParentProcessId FROM Win32_Process WHERE ProcessId=" + me))
                {
                    foreach (System.Management.ManagementObject o in q.Get())
                    {
                        int ppid = Convert.ToInt32(o["ParentProcessId"]);
                        string name = Process.GetProcessById(ppid).ProcessName;
                        return name.Equals("svchost", StringComparison.OrdinalIgnoreCase)
                            || name.Equals("taskeng", StringComparison.OrdinalIgnoreCase)
                            || name.Equals("services", StringComparison.OrdinalIgnoreCase);
                    }
                }
            }
            catch { /* cannot tell -> not scheduler -> the app starts */ }
            return false;
        }

        static bool AutostartWanted()
        {
            try
            {
                string cfg = Path.Combine(Path.GetDirectoryName(Application.ExecutablePath),
                                          "pcoin-tray.cfg");
                if (!File.Exists(cfg)) return true;
                foreach (var line in File.ReadAllLines(cfg))
                {
                    int eq = line.IndexOf('=');
                    if (eq <= 0) continue;
                    if (line.Substring(0, eq).Trim() == "autostart")
                        return line.Substring(eq + 1).Trim() != "0";
                }
            }
            catch { /* an unreadable config must not make the app unstartable */ }
            return true;
        }

        //! A winexe has no console of its own, so borrow the one it was started
        //! from. Only used by --selftest.
        [DllImport("kernel32.dll")]
        static extern bool AttachConsole(int dwProcessId);

        /**
         * Runs the wake-from-sleep recovery against the live node and narrates
         * it. Not a mock: it asks the real node for its peer count, and if that
         * is zero it issues the same `addnode onetry` nudge the resume handler
         * issues. On a healthy machine it should report peers and stop without
         * touching anything, which is itself the useful result -- it proves the
         * count is readable and that the handler would not fire needlessly.
         */
        static int ResumeSelfTest()
        {
            var dir = Path.GetDirectoryName(Application.ExecutablePath);
            string datadir = null;
            try
            {
                foreach (var line in File.ReadAllLines(Path.Combine(dir, "pcoin-tray.cfg")))
                    if (line.StartsWith("datadir=", StringComparison.OrdinalIgnoreCase))
                        datadir = line.Substring(8).Trim();
            }
            catch { }
            if (string.IsNullOrEmpty(datadir)) datadir = @"C:\PCoin\data";
            Console.WriteLine("datadir: " + datadir);

            var rpc = new RpcClient(datadir);
            var pc = rpc.Call("getconnectioncount", "[]");
            if (!pc.Ok || !(pc.Result is double))
            {
                Console.WriteLine("peer count: UNREADABLE -- the handler would retry, not assume zero.");
                Console.WriteLine("RESULT: correct behaviour on an unreadable node.");
                return 0;
            }
            int peers = (int)(double)pc.Result;
            Console.WriteLine("peer count: " + peers);
            if (peers > 0)
            {
                Console.WriteLine("RESULT: peers present, so the resume handler would return without nudging.");
                return 0;
            }

            Console.WriteLine("zero peers -- issuing the same nudge the resume handler issues...");
            rpc.Call("addnode", "[" + Json.Quote(TrayApp.PROBE_SEED) + ",\"onetry\"]");
            Thread.Sleep(9000);
            var after = rpc.Call("getconnectioncount", "[]");
            int now = (after.Ok && after.Result is double) ? (int)(double)after.Result : -1;
            Console.WriteLine("peer count after the nudge: " + (now < 0 ? "unreadable" : now.ToString()));
            Console.WriteLine(now > 0
                ? "RESULT: the nudge recovered the connection. This is what a wake would now do."
                : "RESULT: still nothing; on a real resume it would nudge five more times, then restart the node.");
            return 0;
        }

        [STAThread]
        static int Main(string[] args)
        {
            for (int i = 0; i < args.Length; i++)
            {
                var a = args[i];
                if (a == "--selftest" || a == "-selftest") return SelfTest();
                // PROVE THE WAKE-FROM-SLEEP RECOVERY WITHOUT SLEEPING A MACHINE.
                // SystemEvents.PowerModeChanged cannot be raised from outside,
                // so the recovery path could only ever be reasoned about --
                // and a path that has never run is a path that does not work.
                // This runs exactly what Resume runs, against the real node,
                // and prints what it decided at each step.
                if (a == "--test-resume")
                {
                    AttachConsole(-1);
                    Console.WriteLine();
                    return ResumeSelfTest();
                }
                // Set the forwarding destination on a machine with no desktop.
                // Same validation and same re-probe as the settings dialog; see
                // FleetProvision.cs for why it is not a direct file write.
                if (a == "--fleet-forward" || a == "-fleet-forward")
                {
                    AttachConsole(-1);
                    var rest = new string[Math.Max(0, args.Length - i - 1)];
                    Array.Copy(args, i + 1, rest, 0, rest.Length);
                    Console.WriteLine();
                    return FleetProvision.Run(rest);
                }
            }
            Run(args);
            return 0;
        }

        /**
         * Verify the key derivation against the published BIP32/BIP39/BIP84
         * vectors and print the PCoin test vectors.
         *
         * Anything that touches this app's cryptography must be run through
         * this before it is deployed anywhere.
         */
        static int SelfTest()
        {
            AttachConsole(-1);
            var log = new List<string>();
            bool ok;
            try { ok = SeedSelfTest.Run(log); ok &= Updates.SelfTest(log); }
            catch (Exception ex) { log.Add("EXCEPTION: " + ex); ok = false; }
            var text = string.Join(Environment.NewLine, log.ToArray());
            Console.WriteLine();
            Console.WriteLine(text);
            try
            {
                File.WriteAllText(Path.Combine(Path.GetDirectoryName(Application.ExecutablePath),
                                               "pcoin-selftest.txt"), text);
            }
            catch { }
            return ok ? 0 : 1;
        }

        //! What the node gets when this app starts it: the priority the app came with.
        internal static ProcessPriorityClass NodePriority = ProcessPriorityClass.Normal;

        //! The Task Scheduler starts programs below the normal priority, and the miner may
        //! use every core. With the node above it this app got almost no time: on a PC with
        //! 6 cores its orders left up to 42 seconds late, "Stop mining" as well. The app
        //! itself needs next to nothing, so it always runs at the normal priority.
        static void RaisePriority()
        {
            try
            {
                using (var me = Process.GetCurrentProcess())
                {
                    var came = me.PriorityClass;
                    if (came != ProcessPriorityClass.BelowNormal && came != ProcessPriorityClass.Idle) return;
                    me.PriorityClass = ProcessPriorityClass.Normal;
                    NodePriority = came;
                }
            }
            catch { }
        }

        static void Run(string[] args)
        {
            // Refuse to run in session 0.
            //
            // Windows isolates services and anything they launch into session 0,
            // which has no desktop and no notification area. A tray app started
            // there runs perfectly, mines perfectly, and is completely invisible
            // to the person at the keyboard - who reasonably concludes their PC
            // is not mining. Worse, the single-instance mutex below is scoped to
            // the session, so the invisible copy does not prevent a second one
            // in the user's session, and the two fight over the mining mode.
            //
            // This happened on two of three machines: a remote deployment tool
            // launched the app from a service context and the icon never
            // appeared. Exiting here is what makes that self-correcting. It is
            // the first thing done, before any node is started, so there is
            // never a node left behind by the process that gives up.
            try
            {
                if (Process.GetCurrentProcess().SessionId == 0)
                {
                    Note("refusing to start in session 0: a tray icon there is invisible. "
                       + "Launch it in the interactive desktop session instead.");
                    return;
                }
            }
            catch { /* if the session cannot be read, carry on rather than not start */ }

            // --minimized means "started by the autostart shortcut": take the
            // tray icon and stay quiet. Any other launch is a person asking for
            // the app, so it opens the window.
            bool minimized = false;
            foreach (var a in args)
            {
                if (string.Equals(a, "--minimized", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(a, "/minimized", StringComparison.OrdinalIgnoreCase))
                    minimized = true;
            }

            // AUTOSTART IS OFF AND AUTOSTART IS WHAT STARTED US: leave, now.
            //
            // This is the only lever that needs no privilege, and on a real
            // machine it is the only one that works at all. Measured on fleet PC
            // DESKTOP-AKHQ7BJ on 2026-09-10: the tray's own user could neither
            // delete NOR disable the PCoinMiner scheduled task -- both answered
            // "Access is denied" -- and that user was not an administrator, so
            // UAC would have demanded a password they do not have.
            //
            // A task we cannot remove still launches an app that can decline to
            // run. Declining costs nothing and cannot be refused.
            //
            // Before any node is started, like the session-0 check above, so
            // this never leaves a bitcoind behind.
            if (!AutostartWanted() && (minimized || LaunchedByScheduler()))
                return;

            // One instance only: a second tray icon would be confusing and the
            // two would fight over the mining mode.
            //
            // But exiting silently was wrong. Someone who double-clicks the
            // desktop shortcut while the app is already running gets nothing at
            // all and reasonably concludes it is broken -- the same class of
            // mistake as the session-0 bug above, where the app was running fine
            // and simply could not be seen. So a second instance now hands the
            // request to the first one and leaves.
            // GLOBAL, not session-local, and readable across integrity levels.
            // A plain "PCoinTraySingleInstance" mutex lives in the caller's
            // session (Local\), so the v1.3.8 elevated autostart task and a
            // second copy the user double-clicks land in different namespaces and
            // BOTH run. The Global\ name + a World-allow ACL make the first copy
            // -- whatever session or elevation it is in -- the only one: every
            // later copy sees the existing mutex, hands its request to the first,
            // and leaves. (Two NODES were already impossible -- bitcoind holds a
            // datadir lock -- but two tray icons fighting over the mining mode
            // were not, which is what this closes.)
            bool created;
            Mutex mutex;
            try
            {
                var sec = new MutexSecurity();
                sec.AddAccessRule(new MutexAccessRule(
                    new SecurityIdentifier(WellKnownSidType.WorldSid, null),
                    MutexRights.FullControl, AccessControlType.Allow));
                mutex = new Mutex(true, @"Global\PCoinTraySingleInstance", out created, sec);
            }
            catch (UnauthorizedAccessException)
            {
                // The mutex exists with an ACL we cannot open: another instance
                // owns it. Treat exactly like "already running".
                created = false;
                mutex = null;
            }
            using (mutex)
            {
                if (!created)
                {
                    if (!minimized) SignalExistingInstance();
                    return;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                RaisePriority();
                Application.Run(new TrayApp(minimized));
            }
        }

        //! Named event the running instance waits on. A named EventWaitHandle is
        //! the whole IPC mechanism: no sockets, no window messages, no second
        //! file to keep in sync, and it works across the two integrity levels an
        //! installer-launched copy can end up on.
        internal const string SHOW_EVENT = @"Global\PCoinTrayShowWindow";

        /**
         * Ask the already-running copy to show itself.
         *
         * Best-effort by design. If the event cannot be opened -- the other copy
         * is starting up, or is running as a different user -- there is nothing
         * useful to say and nothing safe to do, and starting a second tray
         * anyway would be worse than doing nothing.
         */
        static void SignalExistingInstance()
        {
            try
            {
                using (var ev = EventWaitHandle.OpenExisting(SHOW_EVENT))
                    ev.Set();
            }
            catch (Exception ex)
            {
                Note("could not signal the running instance: " + ex.Message);
            }
        }

        /**
         * Record why the app declined to start.
         *
         * A winexe that exits silently is impossible to diagnose remotely, and
         * the one case that matters here - session 0 - is only ever hit from a
         * remote or service context where there is nobody to show a dialog to.
         */
        internal static void Note(string message)
        {
            try
            {
                File.AppendAllText(
                    Path.Combine(Path.GetDirectoryName(Application.ExecutablePath), "pcoin-tray.log"),
                    DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture)
                        + "  " + message + Environment.NewLine);
            }
            catch { }
        }
    }

    /**
     * How many mining threads this CPU actually gets FASTER with, and the one
     * place the percent -> threads mapping lives.
     *
     * THE CAP APPLIES TO FAST MODE ONLY, and that distinction is the whole
     * point -- capping both would cost light-mode miners a fifth of their rate.
     * Measured on an i9-10920X (12 physical cores, 24 logical, 19.25 MB L3),
     * 40 s per point, same machine, same chain:
     *
     *     threads       4      8      9     12     16     20     24
     *     fast  H/s  1456   2565   2720   2158   1330   1160   1183
     *     light H/s   205    375    392    462    458    505    489
     *
     * Fast mode holds the whole 2080 MiB dataset in RAM and each thread grinds a
     * 2 MiB scratchpad that is designed to sit in L3. 19.25 MB of L3 holds nine
     * of them; past that the threads evict each other's scratchpads and the
     * per-thread rate collapses faster than the extra threads add, so the TOTAL
     * falls -- all twenty-four cores produce less than four do. Light mode has
     * no dataset to stream and recomputes items instead, so it is ALU-bound
     * rather than cache-bound: hyperthread siblings genuinely help, and it keeps
     * climbing to about twenty threads.
     *
     * So the failure this prevents is specific: in FAST mode the top of the
     * slider was strictly worse on every axis at once -- less PCN, more heat,
     * more power, an unusable desktop. The owner who found it had tried 15% and
     * 100% and could not tell them apart, which is exactly right: 100% was
     * 1183 H/s and 15% was 1456. In LIGHT mode the same top of the slider is
     * honest, so it is left alone.
     *
     * UNKNOWN IS NOT UNLIMITED. If the topology cannot be read we fall back to
     * half the logical processors: right on every hyperthreaded machine, merely
     * conservative on the rest. Guessing "all of them" is the one answer we know
     * to be harmful in fast mode.
     */
    static class Cpu
    {
        const uint RELATION_PROCESSOR_CORE = 0;
        const uint RELATION_CACHE = 2;
        const long SCRATCHPAD_BYTES = 2L * 1024 * 1024;   // RANDOMX_SCRATCHPAD_L3

        // SYSTEM_LOGICAL_PROCESSOR_INFORMATION. The trailing union is 16 bytes,
        // so the whole record is 32 on x64 -- Size=32 is load-bearing: with an
        // explicit layout Marshal.SizeOf would otherwise report 24 (the last
        // field's extent) and every record after the first would be misread.
        [StructLayout(LayoutKind.Explicit, Size = 32)]
        struct SLPI
        {
            [FieldOffset(0)]  public ulong ProcessorMask;
            [FieldOffset(8)]  public uint  Relationship;
            [FieldOffset(16)] public byte  CacheLevel;
            [FieldOffset(20)] public uint  CacheSize;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool GetLogicalProcessorInformation(IntPtr buffer, ref uint returnLength);

        static int _useful = -1;
        static int _physical = -1;   // -1 = not read yet; 0 = unreadable

        //! Read the topology once. Failure leaves _physical at 0, which callers
        //! must treat as "unknown", never as "no cores" -- unknown gives no
        //! advice rather than wrong advice.
        static void EnsureTopology(int logicalCores)
        {
            if (_useful > 0) return;

            int answer = Math.Max(1, logicalCores / 2);   // see the note above
            int physical = 0;
            try
            {
                if (IntPtr.Size == 8)
                {
                    uint len = 0;
                    GetLogicalProcessorInformation(IntPtr.Zero, ref len);   // sizing call
                    if (len > 0)
                    {
                        IntPtr buf = Marshal.AllocHGlobal((int)len);
                        try
                        {
                            if (GetLogicalProcessorInformation(buf, ref len))
                            {
                                int stride = Marshal.SizeOf(typeof(SLPI));
                                long l3 = 0;
                                for (int i = 0; i + stride <= (int)len; i += stride)
                                {
                                    var e = (SLPI)Marshal.PtrToStructure(
                                        (IntPtr)(buf.ToInt64() + i), typeof(SLPI));
                                    if (e.Relationship == RELATION_PROCESSOR_CORE) physical++;
                                    else if (e.Relationship == RELATION_CACHE && e.CacheLevel == 3) l3 += e.CacheSize;
                                }
                                int byCache = (int)(l3 / SCRATCHPAD_BYTES);
                                if (physical > 0 && byCache > 0) answer = Math.Min(physical, byCache);
                                else if (physical > 0) answer = physical;
                            }
                        }
                        finally { Marshal.FreeHGlobal(buf); }
                    }
                }
            }
            catch { /* fall back; never let topology detection stop the miner */ }

            _physical = physical;
            _useful = Math.Max(1, Math.Min(answer, logicalCores));
        }

        public static int UsefulThreads(int logicalCores)
        {
            if (logicalCores < 1) logicalCores = 1;
            EnsureTopology(logicalCores);
            return Math.Min(_useful, logicalCores);
        }

        //! percent -> thread count. NOTHING IS CLAMPED HERE.
        //!
        //! An earlier version capped this at UsefulThreads() in fast mode, and
        //! that was the wrong call. The owner set the slider to its maximum,
        //! got nine of twenty-four cores, and asked -- correctly -- why the
        //! control was ignoring him. A slider that silently refuses the value
        //! you gave it is a worse failure than a slider that lets you choose
        //! badly: the first cannot be understood from the screen, the second
        //! can be labelled. Recommend() exists to label it.
        public static int ThreadsFor(int percent, int logicalCores, bool fastMode)
        {
            if (percent <= 0) return 0;
            if (logicalCores < 1) logicalCores = 1;
            int t = (int)Math.Round(logicalCores * percent / 100.0, MidpointRounding.AwayFromZero);
            return Math.Max(1, Math.Min(logicalCores, t));
        }

        //! The thread count measured to be fastest on this machine, or 0 when
        //! there is no useful advice to give. ADVICE ONLY -- never enforced.
        //!
        //! Only meaningful in fast mode: light mode is ALU-bound and keeps
        //! scaling with hyperthreads, so there is nothing to warn about.
        //!
        //! AND ONLY ON MACHINES WITH HYPERTHREADING. The first version applied
        //! the L3 bound unconditionally and an i5-9600K (6 cores, no HT, 9 MB
        //! L3) promptly disproved it: the label said "more than 4 usually mines
        //! LESS" while the machine measured 3thr=1261, 4=1495, 5=1630, 6=1622
        //! H/s -- it climbs to all six cores and plateaus, no cliff anywhere.
        //! The collapse the advice describes needs sibling threads sharing one
        //! core's L1/L2 and TLB; mere scratchpad overcommit against L3 (12 MiB
        //! on 9) turned out to be nearly free. Every HT machine measured so far
        //! agrees with min(physical, L3/2MiB): the 10920X (12P/24L, 19.25 MB)
        //! peaks at 9-10, the 9900K (8P/16L, 16 MB) at 8, the 8700K (6P/12L,
        //! 12 MB) at 6. So: advise only where the data supports it.
        public static int Recommend(int logicalCores, bool fastMode)
        {
            if (!fastMode) return 0;
            if (logicalCores < 1) logicalCores = 1;
            EnsureTopology(logicalCores);
            if (_physical <= 0 || _physical >= logicalCores) return 0;  // no HT visible: no advice
            int r = UsefulThreads(logicalCores);
            return r < logicalCores ? r : 0;
        }

        //! Thread count -> the percent that produces it, for a slider that steps
        //! one CORE at a time. Percent stays the stored unit so that existing
        //! configs, install.ps1 and the tray menu all keep working unchanged.
        public static int PercentForThreads(int threads, int logicalCores)
        {
            if (logicalCores < 1) logicalCores = 1;
            if (threads <= 0) return 0;
            if (threads >= logicalCores) return 100;
            int p = (int)Math.Round(threads * 100.0 / logicalCores, MidpointRounding.AwayFromZero);
            // Round-trip it: the label and the miner must never disagree about
            // how many cores a step means.
            for (int d = 0; d <= 6; d++)
            {
                if (ThreadsFor(p + d, logicalCores, true) == threads) return p + d;
                if (ThreadsFor(p - d, logicalCores, true) == threads) return p - d;
            }
            return Math.Max(1, Math.Min(100, p));
        }

        //! How many cores somebody PICKED, read from the settings of a version that did
        //! not write that down (before v1.5.2). 0 = nobody did.
        //!
        //! The measuring at the start always wrote the level and the fastest number
        //! together. So where the two differ, a person changed the level afterwards.
        //! Per cent is compared as well: above 100 cores it cannot name every count.
        //!
        //! ONE core on a bigger PC does not count: the slider of v1.5.1 stood at 1
        //! when the app started with mining off, and "Start mining" took that.
        public static int PickedBefore(int percent, int optimal, int logicalCores)
        {
            if (percent <= 0 || optimal <= 0) return 0;
            int n = ThreadsFor(percent, logicalCores, true);
            if (n == 1 && logicalCores > 1) return 0;
            return n == optimal || percent == PercentForThreads(optimal, logicalCores) ? 0 : n;
        }

        //! Pool-vs-solo advice, computed from live chain data -- SUGGESTS only,
        //! never switches. Solo pays the whole 50 PCN block but only when THIS
        //! machine finds one, and the average gap between your own blocks is
        //! fixed by difficulty alone. Past a couple of days that gap means long
        //! dry spells with nothing, so a pool's steady share is the better path
        //! for a small miner. A big miner (a block every day or two, or better)
        //! keeps the full reward with tolerable variance, so solo wins -- and a
        //! pool that finds most of the network's blocks is in a position to
        //! reorganise the chain, which is a reason to move capable machines off
        //! one that goes beyond the fee they are paying it.

        //! Expected hashes for one block at difficulty 1. PCoin compares a
        //! RandomX hash against the nBits target exactly as Bitcoin compares a
        //! double-SHA256 one, so this identity carries over unchanged.
        public const double HASHES_PER_DIFFICULTY = 4294967296.0;   // 2^32

        //! Days this machine would wait, on average, between its OWN solo
        //! blocks. 0 means NOT KNOWN and must never be read as "no wait".
        //!
        //! Derived from difficulty, which is exact given nBits and needs no
        //! network hash rate at all. The older form, 144 x (myHps / netHps),
        //! additionally assumed 600 s spacing; this chain's real spacing wanders
        //! well either side of target, so that form read ~7.6% optimistic when
        //! it was last measured and flips to pessimistic the moment implied
        //! spacing falls below 600 s.
        public static double SoloDaysPerBlock(double myHps, double difficulty)
        {
            if (myHps <= 0 || difficulty <= 0) return 0;
            return difficulty * HASHES_PER_DIFFICULTY / myHps / 86400.0;
        }

        //! TWO thresholds, deliberately separate, because they answer different
        //! questions and reach different people.
        //!
        //! ADVICE_DAYS_MAX drives the recommendation line in the Mining-mode
        //! panel. That line is shown on EVERY machine, including installs that
        //! answered the solo question long ago, so moving this number silently
        //! re-advises the whole fleet. Treat it as a published statement.
        //!
        //! OFFER_DAYS_MAX gates the one-time dialog. Moving it changes who gets
        //! ASKED and nothing else.
        //!
        //! They were ONE constant until 2026-09-05, and the coupling was a trap:
        //! "lower the offer gate a little" also flipped the standing advice from
        //! "Pool recommended" to "Solo is fine" for every machine in between,
        //! retroactively and with no dialog. Keep them separate even while they
        //! hold the same value.
        //! Both moved from 2.0 to 7.0 on 2026-09-05, together and deliberately.
        //! Two days was too conservative and it was excluding the population the
        //! pool's block share is actually made of: an ordinary 500 H/s desktop
        //! is ~6.7 days per block, and the argument the 2-day gate was built on
        //! -- "a month with nothing is a real possibility" -- is simply not true
        //! there. At a 7-day gate the chance of a barren 30 days is 1.4%.
        //! Raising OFFER alone would have been the mirror of the bug this split
        //! was made to fix: a dialog arguing for solo on top of a panel reading
        //! "Pool recommended". They move together or not at all, and the swept
        //! invariant in the self-test enforces exactly that.
        public const double ADVICE_DAYS_MAX = 7.0;
        public const double OFFER_DAYS_MAX = 7.0;

        //! An absolute floor on the offer, and A BACKSTOP ONLY.
        //!
        //! It was 3000 H/s, which made it the deciding gate: at difficulty 0.0635
        //! the days gate binds at ~1578 H/s, so machines between 1578 and 3000
        //! were told "Solo is fine at your hash rate" by the window and were
        //! never asked -- a silent band 1.9x wide, and exactly the population the
        //! pool's block share is made of.
        //!
        //! The value matters more than it looks. A floor is INERT while
        //! difficulty * 2^32 / (OFFER_DAYS_MAX * 86400) exceeds it, and DECISIVE
        //! below that; the changeover is at difficulty
        //! SOLO_MIN_HPS * OFFER_DAYS_MAX * 86400 / 2^32.
        //!
        //! The floor is therefore NOT independent of the gate: widening the gate
        //! narrows the range of floors that stay backstops. At 1000 with the old
        //! 2-day gate the changeover was 0.0402, a comfortable 37% below the
        //! chain. Keeping 1000 under the 7-day gate would put it at 0.1408 --
        //! roughly twice today's difficulty, so the floor would be the deciding
        //! gate from the moment it shipped and would reopen the silent band this
        //! whole change exists to close. 300 restores the margin: its changeover
        //! is 0.0422, about 37% under today, the same distance 1000 had before.
        //! Do not raise it to "tune" who is offered -- that is OFFER_DAYS_MAX's
        //! job, in the unit the user is actually shown. If you widen the gate
        //! again, re-derive this.
        public const double SOLO_MIN_HPS = 300.0;

        //! The offer predicate, pure and in one place so it can be tested.
        //!
        //! It lived inline in MaybeOfferSolo beside a blocking RPC and a UI
        //! marshal, so nothing exercised it and the only automated check on the
        //! rule that decides where block rewards go was a pair of loose
        //! comparisons on one constant.
        //!
        //! Unknown resolves to NO: a difficulty that could not be read is not a
        //! low difficulty (doc/ENGINEERING-INVARIANTS.md).
        public static bool ShouldOfferSolo(double hps, double difficulty)
        {
            if (hps < SOLO_MIN_HPS) return false;
            double days = SoloDaysPerBlock(hps, difficulty);
            return days > 0 && days <= OFFER_DAYS_MAX;
        }

        //! Why ShouldOfferSolo said no, for the log. On a fleet machine with no
        //! desktop this is the only way to find out that nothing happened.
        public static string WhyNotOffered(double hps, double difficulty)
        {
            if (hps < SOLO_MIN_HPS)
                return string.Format(CultureInfo.InvariantCulture,
                    "measured {0:0} H/s is below the {1:0} H/s floor", hps, SOLO_MIN_HPS);
            double days = SoloDaysPerBlock(hps, difficulty);
            if (days <= 0) return "difficulty is not readable, so nothing is claimed";
            return string.Format(CultureInfo.InvariantCulture,
                "{0:0.0} days per block is over the {1:0.0} day gate", days, OFFER_DAYS_MAX);
        }

        public sealed class ModeAdvice
        {
            public bool Ready;            // false until the arithmetic is possible
            public bool PreferPool;       // the recommended mode
            public double DaysPerBlock;   // 0 = not known
            public string Line = "";      // the human-readable recommendation
        }

        //! @p difficulty is the exact input. @p netHps is a fallback for the one
        //! case where getblockchaininfo did not answer and getmininginfo did;
        //! with neither readable this stays not-Ready and says "measuring",
        //! because an unreadable chain is not a recommendation.
        public static ModeAdvice AdviseMode(double myHps, double difficulty, double netHps)
        {
            var a = new ModeAdvice();
            double daysPerBlock = SoloDaysPerBlock(myHps, difficulty);
            if (daysPerBlock <= 0 && myHps > 0 && netHps > 0)
                daysPerBlock = netHps / (myHps * 144.0);         // 600 s target => 144 blocks/day
            if (daysPerBlock <= 0) { a.Line = "Measuring your hash rate against the network..."; return a; }
            a.Ready = true;
            a.DaysPerBlock = daysPerBlock;
            string when = daysPerBlock < 1.0
                ? string.Format(CultureInfo.InvariantCulture, "about {0:0.0} blocks a day solo", 1.0 / daysPerBlock)
                : string.Format(CultureInfo.InvariantCulture, "about {0:0} day(s) between blocks solo", daysPerBlock);
            if (daysPerBlock > ADVICE_DAYS_MAX)
            {
                a.PreferPool = true;
                a.Line = "Pool recommended — at your hash rate that is " + when + ", so long dry spells. A pool pays a steady share instead.";
            }
            else
            {
                a.PreferPool = false;
                a.Line = "Solo is fine at your hash rate (" + when + ") — you keep the full block reward.";
            }
            return a;
        }
    }

    class TrayApp : ApplicationContext
    {
        readonly NotifyIcon _icon = new NotifyIcon();
        readonly System.Windows.Forms.Timer _timer = new System.Windows.Forms.Timer();
        readonly string _dir;          // folder holding bitcoind.exe / bitcoin-cli.exe
        readonly string _cfgPath;      // our own settings, next to the exe
        readonly Icon _iconMining;
        readonly Icon _iconIdle;

        //! Mining effort is expressed as a percentage of the machine, which is
        //! meaningful on any CPU, unlike a raw core count. 0 means not mining.
        //! Fast mode is a per-PC choice, not a network one: it changes how this
        //! machine computes hashes, never what the chain accepts. Off by default
        //! because it costs ~2 GB and the owner should opt in knowingly.
        //! Fast mode is the default: it is ~6.7x light mode (measured 2690 vs
        //! 400 H/s on a 24-thread i9), and the NODE already refuses it on
        //! machines that cannot take it -- no RandomX JIT, too little RAM
        //! installed, or too little available -- reporting why either way. The
        //! checkbox stays so it can be turned off, because the node can measure
        //! memory but cannot know intent: a laptop on battery, a shared box, or
        //! someone playing a game on the same PC are all reasons to say no that
        //! no amount of probing will discover.
        bool _fastMode = true;
        //! Persisted INTENT for "start with Windows". install.ps1 reads it
        //! back on every upgrade, so turning it off stays off.
        bool _autostartPref = true;
        const int DEFAULT_PERCENT = 50;
        static readonly int[] PERCENT_STEPS = { 10, 25, 50, 75, 100 };

        //! Which thread counts the menu offers.
        //!
        //! Every count up to 16 cores -- that covers every machine this project
        //! has measured, and a miner throttling a work PC wants 3, not "the
        //! nearest of five percentages". Above 16, 1-8 individually (throttling
        //! happens at the low end) and then every fourth, so a 64-core box does
        //! not produce a 64-item context menu. `cores` is always included, so
        //! "all cores" can never go missing.
        static System.Collections.Generic.List<int> ThreadChoices(int cores)
        {
            var list = new System.Collections.Generic.List<int>();
            if (cores < 1) cores = 1;
            if (cores <= 16)
            {
                for (int n = 1; n <= cores; n++) list.Add(n);
                return list;
            }
            for (int n = 1; n <= 8; n++) list.Add(n);
            for (int n = 12; n < cores; n += 4) list.Add(n);
            list.Add(cores);
            return list;
        }

        //! The wallet this app has always used. It is never renamed, never
        //! unloaded and never altered by the recovery-phrase work; a
        //! phrase-backed wallet is added beside it.
        const string WALLET_MAIN = "main";

        string _address = "";
        string _addressWallet = "";    // which wallet the payout address belongs to
        //! Pool to mine for, as host:port. EMPTY MEANS SOLO -- that is the
        //! default and the behaviour every existing install keeps. Set
        //! `poolurl=pool.example.com:3333` in pcoin-tray.cfg to switch this machine.
        string _poolUrl = "";
        string _datadir = "";          // empty = bitcoind's default location
        int _percent = DEFAULT_PERCENT;
        bool _mining;
        //! The number of cores somebody PICKED, 0 = automatic: measured at every start.
        //!
        //! Kept apart from _percent on purpose. That is what the measuring writes and
        //! it becomes 0 in the file while mining is off, so up to v1.5.1 a choice was
        //! gone at the next start: set to 2 for a quiet PC, found at 4 the next day.
        int _chosenCores;

        // Auto-calibration. RandomX fast mode does not scale with cores past the
        // point the 2 MiB scratchpads stop fitting in L3, so the best thread count
        // is a property of THIS CPU. The miner measures it instead of trusting the
        // slider. _optimalThreads is the last measured fastest count (0 = unknown);
        // _calibStatus is non-null while a benchmark is running.
        //! The measurement that runs now; null = none. Each run has its own object. A
        //! choice, "Not mining" and another pool take it away, and the run sees at its
        //! next step that it is over -- also when a new one has already begun.
        volatile object _tune;
        int _tuneThreads;              // the number it tries at this moment
        bool Tuning { get { return _tune != null; } }
        //! A measurement sends a new number every few seconds. One that somebody just
        //! ended must not send its next one after theirs, and must not write its result
        //! over their choice: one gate for the orders to the node, one for the level.
        //! The window's thread takes only the second, which is held no longer than it
        //! takes to write the settings.
        readonly object _orderGate = new object();
        readonly object _levelGate = new object();
        volatile bool _tuneOwed;       // the last sweep ended because the pool gave no work
        int _optimalThreads;
        //! What the last auto-tune actually MEASURED this machine at, in H/s
        //! (0 = never measured). Persisted because that benchmark is the one
        //! moment this PC's true rate is known: the live figure is 0 whenever
        //! the miner is stopped, restarting, or still building the RandomX
        //! dataset, and the solo-vs-pool arithmetic is exactly what needs it.
        double _measuredHps;
        //! The one-time solo-vs-pool question has been put to this machine.
        //! Sticky whatever the answer was, exactly as _seedDeclined is: a
        //! machine that has been asked is never asked again.
        bool _soloAsked;
        //! One log line per sync wait, not one per retry: the recovery branch
        //! calls StartMining every few seconds and would otherwise fill the log.
        bool _soloSyncWaitLogged;
        //! Auto-tune was skipped because solo could not start. Without this the
        //! machine would never be tuned at all: Calibrate runs once, at start.
        bool _calibDeferred;
        //! Consecutive FULL polls that said the chain is current. Solo needs a
        //! run of them, not one.
        int _syncOkPolls;
        const int SYNC_OK_POLLS_REQUIRED = 3;

        /**
         * Is it unsafe to start SOLO mining right now?
         *
         * UNKNOWN IS NOT "NO", and getting that wrong cost a real machine. On a
         * fresh solo install the tray began mining at height 16 of 6,806 and
         * found three blocks on its own fork before the first chain read landed,
         * because `_syncing` is a bool that starts FALSE and is only assigned on
         * a FULL poll. "We have not looked yet" read as "not syncing"
         * (doc/ENGINEERING-INVARIANTS.md). `_haveChainInfo` is the flag that distinguishes them.
         *
         * A second reason this must not lean on one field: on PCoin the node's
         * own `initialblockdownload` CANNOT be trusted. IBD is gated on
         * nMinimumChainWork, which this chain sets to 0, so it reported FALSE at
         * height 32 of 6,806 -- and `verificationprogress` returned 1.0 at the
         * same moment because chainTxData is zeroed. The only honest signal is
         * headers-minus-blocks, which is what Reading.Syncing is built from.
         */
        //! ONE "caught up" READING IS NOT CAUGHT UP. During initial sync the node
        //! fetches headers in batches, so blocks repeatedly draws level with the
        //! headers it has SO FAR and `headers - blocks` dips to zero between
        //! batches. Measured on a fresh install: the miner started and stopped
        //! four times in ninety seconds, and each of those blips was solo mining
        //! on a tip thousands of blocks behind -- the exact thing this guard
        //! exists to stop, leaking through in slices.
        //!
        //! So the "current" side needs a run of agreeing polls, while the
        //! "behind" side takes effect on the first one. Asymmetric on purpose:
        //! being slow to start costs a few seconds, being quick to start costs
        //! work on a doomed fork.
        bool SoloBlockedBySync()
        {
            return !_haveChainInfo || _syncing || _syncOkPolls < SYNC_OK_POLLS_REQUIRED;
        }

        // ---------- a wedged node, which the sync guard above CANNOT see ----------
        //
        // THE FAILURE, MEASURED TWICE ON THE SAME MACHINE. A node's networking
        // stalls: it keeps its connections, answers RPC, reports no error, and
        // simply stops advancing. Observed on office01 on 2026-09-08 stuck 85
        // blocks back for FOURTEEN HOURS, and again on 2026-09-12 stuck 28
        // blocks back. It mined solo the whole time, and every hash was spent
        // extending a tip the network had left behind - work that can never pay.
        //
        // WHY SoloBlockedBySync() IS BLIND TO IT. That guard is built on
        // `headers - blocks`, which is the only honest signal DURING a sync. But
        // a wedged node stops receiving headers as well as blocks, so both
        // counters freeze together: the node read `blocks=7592 headers=7592`
        // while the network was at 7620. Zero difference, `initialblockdownload`
        // false, `verificationprogress` 1.0 - every field says "current".
        // A stall is indistinguishable from being caught up, from the inside.
        //
        // WHY A TIMER ALONE IS THE WRONG FIX. "Tip has not moved for N minutes"
        // cannot tell a wedged node from a quiet chain, and stopping on a quiet
        // chain throws away real work. Measured over the 300 blocks before
        // 7620: median gap 427 s, p99 43 min, MAX 56.5 MIN, and 12 gaps over
        // half an hour. An hour of silence is normal here.
        //
        // SO ASK THE NETWORK. `startingheight` is exchanged in the P2P version
        // handshake, so a FRESH connection reports the peer's real height even
        // when ours is frozen. `addnode <seed> onetry` forces that handshake on
        // demand. This is exactly the manual diagnosis that identified both
        // incidents: office01 said 7592 while a newly-connected peer said 7620.
        // Existing peers are useless for this - their `startingheight` is from
        // whenever they connected, which on a stuck node is long stale.
        //
        // Recovery is a node restart, which is what fixed it by hand both times.
        // It is deliberately NOT "stop mining": a stalled node is the fault, and
        // pausing would leave the machine idle instead of working again. Once
        // restarted the node re-syncs, `headers - blocks` becomes large, and the
        // ordinary guard above correctly holds solo back until it is current -
        // so this composes with what is already there rather than duplicating it.

        //! Tip unchanged this long: worth asking the network where it is. Well
        //! inside the 56.5-minute maximum gap measured above, because the probe
        //! is cheap and answers the question rather than guessing at it.
        const int STALE_PROBE_MINUTES = 20;
        //! Do not re-probe more often than this.
        const int PROBE_COOLDOWN_MINUTES = 10;
        //! Do not restart the node more often than this, however bad it looks. A
        //! restart costs a RandomX dataset rebuild (minutes on a small box), so a
        //! restart loop would be worse than the stall it is treating.
        const int RESTART_COOLDOWN_MINUTES = 30;
        //! How far ahead a peer must be before we call ourselves behind. Small,
        //! because the probe answers a yes/no question, but not zero: a peer one
        //! block ahead is ordinary propagation, not a stall.
        const int BEHIND_BY_BLOCKS = 3;
        //! Where to ask. The DNS seed, which is the same name a fresh node uses
        //! to bootstrap, so it needs no new configuration to exist.
        // internal so the --test-resume entry point can nudge the same seed
        internal const string PROBE_SEED = "seed.pc.am:9444";

        /**
         * The two decisions above, as pure functions, so they can be checked
         * with vectors instead of by waiting twenty minutes on a real machine.
         * Everything that talks to the node stays outside.
         */
        internal static class StaleTip
        {
            /** Is it worth spending a probe right now? */
            public static bool ShouldProbe(bool solo, bool haveChainInfo, bool syncing, bool mining,
                                           double tipStillMinutes, double sinceLastProbeMinutes)
            {
                if (!solo) return false;              // pool work is unaffected by our tip
                if (!haveChainInfo) return false;     // never looked: unknown is not "stuck"
                if (syncing) return false;            // already known behind, ordinary guard has it
                if (!mining) return false;            // nothing is being wasted
                if (tipStillMinutes < STALE_PROBE_MINUTES) return false;
                return sinceLastProbeMinutes >= PROBE_COOLDOWN_MINUTES;
            }

            /**
             * What the probe proved. UNKNOWN is its own answer and must never
             * collapse into "behind" - a seed we could not reach is not evidence
             * that the network moved on (doc/ENGINEERING-INVARIANTS.md).
             */
            public enum Verdict { Unknown, Quiet, Behind }

            public static Verdict Judge(long ourHeight, long bestPeerHeight)
            {
                if (ourHeight <= 0) return Verdict.Unknown;
                if (bestPeerHeight < 0) return Verdict.Unknown;
                return bestPeerHeight > ourHeight + BEHIND_BY_BLOCKS ? Verdict.Behind : Verdict.Quiet;
            }
        }

        long _tipHeightSeen = -1;
        DateTime _tipChangedUtc = DateTime.MinValue;
        DateTime _lastProbeUtc = DateTime.MinValue;
        DateTime _lastStaleRestartUtc = DateTime.MinValue;
        //! A probe or a stale-restart is in flight on its own thread.
        volatile bool _staleBusy;

        /**
         * Remember when the tip last moved. Called on every FULL poll.
         *
         * The clock is the TRAY's, not the block's. Block timestamps on this
         * chain are not monotonic in height and may sit 15 minutes in the future
         * (LWMA_MAX_FUTURE_BLOCK_TIME), so "age of the tip" computed from them
         * can be negative or wildly wrong. How long WE have watched the height
         * sit still has neither problem.
         */
        void NoteTipHeight(long height)
        {
            if (height <= 0) return;
            if (height != _tipHeightSeen)
            {
                _tipHeightSeen = height;
                _tipChangedUtc = DateTime.UtcNow;
            }
            else if (_tipChangedUtc == DateTime.MinValue)
            {
                _tipChangedUtc = DateTime.UtcNow;
            }
        }

        /** Minutes the tip has sat still, or -1 when we have not watched long enough. */
        double TipStillMinutes()
        {
            if (_tipChangedUtc == DateTime.MinValue) return -1;
            return (DateTime.UtcNow - _tipChangedUtc).TotalMinutes;
        }

        /**
         * If the tip has not moved for a while, ask the network whether it has
         * moved on without us, and restart the node if it has.
         *
         * Solo only. A pool miner works on the job the pool hands it, so a
         * stalled local node costs it nothing (see StartMining) - restarting the
         * node underneath a pool miner would be pure loss.
         */
        void MaybeRecoverStaleTip()
        {
            if (_staleBusy) return;
            double still = TipStillMinutes();
            if (still < 0) return;                            // not watched long enough
            double sinceProbe = _lastProbeUtc == DateTime.MinValue
                ? double.MaxValue
                : (DateTime.UtcNow - _lastProbeUtc).TotalMinutes;
            if (!StaleTip.ShouldProbe(string.IsNullOrEmpty(_poolUrl), _haveChainInfo, _syncing,
                                      _mining, still, sinceProbe)) return;

            _lastProbeUtc = DateTime.UtcNow;
            _staleBusy = true;
            var t = new Thread(() =>
            {
                try { ProbeAndRecover(still); }
                catch (Exception ex) { try { Program.Note("stale-tip check failed: " + ex.Message); } catch { } }
                finally { _staleBusy = false; }
            }) { IsBackground = true, Name = "pcoin-stale-tip" };
            t.Start();
        }

        /**
         * COMING BACK FROM SLEEP, THE NODE IS ALONE AND STAYS ALONE.
         *
         * Reported 2026-09-17 by a user running 1.4.28: "When I wake it up from
         * sleep I have to close the miner completely and restart it because it
         * is at 0 Peers every time." That is exactly right, and nothing in this
         * app was listening for the machine waking up.
         *
         * What happens: suspend takes the network interface down under
         * bitcoind. Its sockets are dead but it does not know yet -- Core only
         * gives up on a silent peer after a long inactivity timeout -- and the
         * addresses it would dial are the ones that just failed. The user is
         * left staring at 0 peers with a node that looks alive, and a full
         * restart is the only thing that fixes it. It costs them every block
         * their machine would have worked on in between.
         *
         * The nudge is `addnode <seed> onetry`, the same mechanism the height
         * probe above already uses: it forces a fresh handshake now rather than
         * waiting for Core's own timers. It is tried several times with a gap,
         * because the network stack is often not ready the instant Windows says
         * Resume.
         *
         * AN RPC THAT DID NOT ANSWER IS NOT "ZERO PEERS" (doc/ENGINEERING-INVARIANTS.md). A
         * failed getconnectioncount leaves the count unknown and simply tries
         * again; only a real zero drives the nudge, and only a real zero that
         * survives every attempt escalates to restarting the node.
         */
        //! 0 = idle, 1 = a recovery is already running. A laptop lid can
        //! produce several Resume events in quick succession, and suspend/wake
        //! cycles overlap: without this, two recoveries would nudge in step and
        //! could both reach the escalation and restart the node on top of each
        //! other. One at a time; the later events have nothing to add because
        //! the running one re-reads the peer count every fifteen seconds.
        int _resumeBusy;

        void OnPowerModeChanged(object sender, PowerModeChangedEventArgs e)
        {
            if (e.Mode != PowerModes.Resume) return;
            // Do NOT work on the event thread: Windows delivers this on a
            // system thread and a slow handler delays the whole resume.
            var t = new Thread(ReconnectAfterResume);
            t.IsBackground = true;
            t.Start();
        }

        void ReconnectAfterResume()
        {
            if (Interlocked.CompareExchange(ref _resumeBusy, 1, 0) != 0) return;
            try { ReconnectAfterResumeCore(); }
            finally { Interlocked.Exchange(ref _resumeBusy, 0); }
        }

        void ReconnectAfterResumeCore()
        {
            // Windows says Resume before the adapter has an address. Dialling
            // into that reliably fails and burns an attempt.
            Thread.Sleep(15000);

            for (int attempt = 1; attempt <= 6; attempt++)
            {
                int peers;
                if (!TryPeerCount(out peers))
                {
                    Thread.Sleep(15000);      // could not ask; ask again
                    continue;
                }
                if (peers > 0) return;        // it found its own way back

                _rpc.Call("addnode", "[" + Json.Quote(PROBE_SEED) + ",\"onetry\"]");
                Thread.Sleep(15000);
            }

            // Six nudges over roughly two minutes and still nothing. The node
            // is wedged rather than slow, and restarting it is what the user
            // was doing by hand -- except this keeps the app, the wallet and
            // the mining settings, and they do not have to notice.
            //
            // RestartNodeForStall(), NOT ReviveNode(). The two are not
            // interchangeable and the difference is the whole escalation:
            // ReviveNode() opens with `if (NodeOwnsOurDatadir()) return;`
            // because its job is to START a node that has GONE, and starting a
            // second bitcoind on a live datadir corrupts it. Here the node is
            // demonstrably alive -- it just answered getconnectioncount -- so
            // that guard fires every time and the escalation did nothing at
            // all. RestartNodeForStall() stops our node, waits for the datadir
            // lock to clear, and brings it back, which is what a wedged-but-
            // running node needs and what the stale-tip path already uses.
            int last;
            if (TryPeerCount(out last) && last == 0)
            {
                Program.Note("resume: still 0 peers after six nudges; restarting the node");
                try { RestartNodeForStall(); } catch { }
            }
        }

        //! true only when the node actually answered. `count` is untouched
        //! otherwise, so a failed read can never be mistaken for zero.
        bool TryPeerCount(out int count)
        {
            count = -1;
            try
            {
                var r = _rpc.Call("getconnectioncount", "[]");
                // Same shape the status poll uses: the result is a bare number,
                // not an object with a field to look up.
                if (!r.Ok || !(r.Result is double)) return false;
                count = (int)(double)r.Result;
                return true;
            }
            catch { return false; }
        }

        /**
         * The probe itself, on its own thread because it sleeps.
         *
         * A failure to reach the seed resolves NOTHING and must not trigger a
         * restart: "I could not ask" is not "the network has moved on"
         * (doc/ENGINEERING-INVARIANTS.md). Only a peer that actually reports a greater height
         * counts as evidence.
         */
        void ProbeAndRecover(double stillMinutes)
        {
            long mine = _height;
            if (mine <= 0) return;

            // onetry: connect once, do not add it to the permanent list.
            _rpc.Call("addnode", "[" + Json.Quote(PROBE_SEED) + ",\"onetry\"]");
            Thread.Sleep(9000);

            long best = -1;
            var pi = _rpc.Call("getpeerinfo", "[]");
            if (pi.Ok)
            {
                var arr = Json.Arr(pi.Result);
                if (arr != null)
                    foreach (var p in arr)
                    {
                        double? sh = Json.Number(p, "startingheight");
                        if (sh.HasValue && sh.Value > best) best = (long)sh.Value;
                    }
            }
            var verdict = StaleTip.Judge(mine, best);
            if (verdict == StaleTip.Verdict.Unknown)
            {
                Program.Note("stale-tip check: no peer answered, resolving nothing (tip still " +
                             stillMinutes.ToString("0", CultureInfo.InvariantCulture) + " min)");
                return;
            }
            if (verdict == StaleTip.Verdict.Quiet)
            {
                // The chain really is just quiet. Keep mining - this tip is the
                // best one there is, and stopping would throw away real work.
                Program.Note("stale-tip check: chain is quiet, not stuck (ours " + mine +
                             ", network " + best + ", tip still " +
                             stillMinutes.ToString("0", CultureInfo.InvariantCulture) + " min)");
                return;
            }

            Program.Note("STALE TIP: ours " + mine + ", network " + best + " (" + (best - mine) +
                         " behind) after " + stillMinutes.ToString("0", CultureInfo.InvariantCulture) +
                         " min. Solo work on this tip cannot pay; restarting the node.");

            if ((DateTime.UtcNow - _lastStaleRestartUtc).TotalMinutes < RESTART_COOLDOWN_MINUTES)
            {
                Program.Note("stale-tip: restart held off, one was done less than " +
                             RESTART_COOLDOWN_MINUTES + " min ago");
                return;
            }
            _lastStaleRestartUtc = DateTime.UtcNow;
            RestartNodeForStall();
        }

        /**
         * Stop the node cleanly and let EnsureNode bring it back.
         *
         * Same shape as the fast-mode restart: hold the watchdog off with
         * _reviveBusy, because ReviveNode cannot tell a deliberate stop from a
         * crash and would race this thread into starting a SECOND bitcoind on
         * one data directory. `stop` rather than a kill, to avoid the
         * unclean-shutdown rescan.
         */
        void RestartNodeForStall()
        {
            try
            {
                _reviveBusy = true;
                Cli("stopmining");
                Cli("stop");
                // OURS, not any bitcoind. Watching for every bitcoind to
                // disappear means this loop can never break on a PC that also
                // runs PCoinWallet -- it would burn the full 120 seconds on
                // every stall restart, waiting for a node that was never going
                // to stop because it is not ours and we never asked it to.
                for (int i = 0; i < 120; i++)
                {
                    if (!NodeOwnsOurDatadir()) break;
                    Thread.Sleep(1000);
                }
                _nodeUp = false;
                EnsureNode();
                // Force the sync gate to re-earn its run of agreeing polls, so
                // solo cannot resume against a half-read chain.
                _syncOkPolls = 0;
                _tipHeightSeen = -1;
                _tipChangedUtc = DateTime.MinValue;
                Program.Note("stale-tip: node restarted");
            }
            finally { _reviveBusy = false; }
        }
        //! A recovery-phrase window is open. Set only around the automatic
        //! wizard, which fires from the same node-ready path that starts
        //! auto-tuning.
        //!
        //! NOTHING READS THIS ANY MORE (hence CS0414). Its only reader was the
        //! solo-offer modal, which deferred rather than open a window over
        //! somebody's twelve words; that modal was removed 2026-09-10. The flag
        //! is kept because it is the only signal that the phrase wizard is on
        //! screen, and the next thing that wants to avoid covering it will need
        //! exactly this. Delete it if that never happens.
        volatile bool _phraseUiOpen;
        volatile string _calibStatus;
        bool _seedDeclined;            // the user was offered a phrase and said no
        int _threads;                  // derived from _percent, reported by the node
        bool _nodeUp;
        bool _hashing;                 // observed: is the node actually hashing?
        Process _node;                 // set only if we launched it ourselves
        bool _startedNode;
        //! One attempt per session to get an ADOPTED node into fast mode. See
        //! MaybeRestartAdoptedLightNode.
        bool _adoptedLightFixTried;
        //! THE RECOVERY THAT RESTARTS A STALLED MINER RAN ONCE A SECOND.
        //! These three make it one attempt at a time, spaced out. See the
        //! comment at the branch itself -- that is where the damage was.
        bool _startInFlight;
        bool _noAddressLogged;
        bool _cliMissingLogged;
        DateTime _lastStartAttempt = DateTime.MinValue;
        const int START_RETRY_SECONDS = 15;
        double _hashrate;
        long _blocksFound;
        bool _poolMining;              // observed from the node, not from _poolUrl
        long _sharesAccepted;
        long _sharesRejected;
        string _poolState = "";        // the node's own word: mining, refused, connecting, ...
        string _poolStatus = "";       // empty means the pool connection is fine
        string _refusalTold = "";      // the pool whose refusal the user has been told about
        // Share heartbeat: the clock time at which sharesAccepted last rose, so
        // the window can show "last share N s ago" -- a live pulse a bare
        // counter lacks. -1 until the first accepted share of this pool session.
        readonly System.Diagnostics.Stopwatch _shareClock = System.Diagnostics.Stopwatch.StartNew();
        long _lastShareMs = -1;
        long _height;
        int _cores = Environment.ProcessorCount;

        RpcClient _rpc;                // HTTP RPC; anything carrying key material uses this
        SeedWallet _seed;
        PhraseInfo _phrase;            // null until a recovery phrase exists
        int _balanceTick;
        bool _balanceBusy;
        readonly Form _sync = new Form();   // never shown; used to get onto the UI thread

        // Automatic forwarding of mined coins. Opt-in, starts empty, and its
        // own state lives in pcoin-forward.json rather than pcoin-tray.cfg -
        // install.ps1 rewrites that config wholesale on every upgrade and would
        // destroy an in-flight sweep record with it.
        ForwardStore _forwardStore;
        ForwardEngine _forward;
        HashSet<string> _loadedWallets = new HashSet<string>(StringComparer.Ordinal);

        MinerWindow _window;           // created the first time it is opened
        bool _pollBusy;                // a status poll is in flight
        int _tick;                     // timer ticks, one per second
        bool _haveChainInfo;           // height/peers/difficulty have been read once
        bool _nodeEverUp;              // the node has answered at least once
        string _problem;               // why the node is unreachable, in words
        bool _reviveBusy;              // a node restart is in flight
        int _reviveCooldown;           // ticks to wait before trying again
        readonly RateHistory _history = new RateHistory();

        // The node's own vitals, refreshed rarely: enumerating processes is far
        // more expensive than an RPC call and none of it changes second to
        // second.
        int _nodePid;
        double _nodeMemMb;
        TimeSpan _nodeUptime;
        int _procTick;

        // Latest readings that both the menu and the window display. Held as
        // text because that is what both show, and null means "not known yet"
        // rather than zero.
        string _balPhraseText;
        string _balOldText;
        int _peers = -1;
        long _headers;
        double _progress = 1.0;
        bool _syncing;
        double _difficulty;
        double _networkHps;   // whole-network H/s, for pool-vs-solo advice
        string _nodeVersion = "";
        int _versionTick;

        readonly ToolStripMenuItem _miStatus = new ToolStripMenuItem("Starting...") { Enabled = false };
        ToolStripMenuItem _miOptimal;   // shows the measured fastest thread count; click = use it
        readonly ToolStripMenuItem _miChain = new ToolStripMenuItem("") { Enabled = false };
        readonly ToolStripMenuItem _miEarned = new ToolStripMenuItem("") { Enabled = false };
        readonly ToolStripMenuItem _miBackedUp = new ToolStripMenuItem("") { Enabled = false, Visible = false };
        readonly ToolStripMenuItem _miOldWallet = new ToolStripMenuItem("") { Enabled = false, Visible = false };
        // Forwarding gets three lines, not one: what it is doing, WHERE it is
        // sending (always, from persisted intent), and the last forward with its
        // transaction id. A destination hidden inside a status sentence is a
        // destination nobody checks.
        readonly ToolStripMenuItem _miForward = new ToolStripMenuItem("") { Enabled = false, Visible = false };
        readonly ToolStripMenuItem _miForwardTo = new ToolStripMenuItem("") { Enabled = false, Visible = false };
        readonly ToolStripMenuItem _miForwardLast = new ToolStripMenuItem("") { Enabled = false, Visible = false };
        ToolStripMenuItem _miPhrase;
        ToolStripMenuItem _miMigratePq;
        ToolStripMenuItem _miOff;
        ToolStripMenuItem _miAutostart;
        ToolStripMenuItem _miUpdate;
        Process _updater;             // the installer's window, once the update button was used
        bool _pqV2Active;
        bool _hasPqDescriptors;
        bool _pqUpgradeAttempted;
        UpdateInfo _update = new UpdateInfo();
        DateTime _lastUpdateCheck = DateTime.MinValue;
        //! How often to ask pc.am whether there is a newer build. ONE
        //! constant, used by both the throttle and the timer -- they were two
        //! literals and two literals drift.
        const double UPDATE_CHECK_HOURS = 5.0;
        //! Up to this much random slack on each interval, so a fleet that was
        //! restarted together does not stay in lockstep for ever and arrive at
        //! the server in a spike. Chosen per-tick, not once, so two machines
        //! that happen to draw the same offset drift apart on the next one.
        const int UPDATE_JITTER_MINUTES = 20;
        static readonly Random _jitter = new Random();
        readonly Dictionary<int, ToolStripMenuItem> _miPercent = new Dictionary<int, ToolStripMenuItem>();

        //! Percentage of the machine -> worker threads. Always at least one
        //! thread, never more than the machine has.
        int ThreadsFor(int percent) { return Cpu.ThreadsFor(percent, _cores, FastModeActive); }

        public TrayApp() : this(false) { }

        public TrayApp(bool minimized)
        {
            _dir = Path.GetDirectoryName(Application.ExecutablePath);
            _cfgPath = Path.Combine(_dir, "pcoin-tray.cfg");
            // Both states share the graphite field so the app is recognisable at
            // a glance; mining vs idle is carried by the brightness of the mark.
            // Graphite is nearly invisible against a dark taskbar, which is the
            // point -- what you see is the coin floating, not a dark square.
            _iconMining = MakeIcon(Color.FromArgb(0x26, 0x2B, 0x33), Color.White);
            _iconIdle = MakeIcon(Color.FromArgb(0x26, 0x2B, 0x33), Color.FromArgb(0x7C, 0x87, 0x94));

            LoadConfig();
            _rpc = new RpcClient(_datadir);
            // Wake-from-sleep leaves the node with no peers and no intention of
            // finding any; see ReconnectAfterResume. Subscribed here because it
            // needs _rpc, and unsubscribed in Quit -- SystemEvents holds a
            // strong reference to the handler and would otherwise keep this
            // object alive after the app is asked to close.
            SystemEvents.PowerModeChanged += OnPowerModeChanged;
            _seed = new SeedWallet(_rpc);
            _phrase = PhraseInfo.Load(_dir);
            var force = _sync.Handle;   // realise the handle so Invoke works later

            // Forwarding is opt-in and starts empty; constructing the engine
            // sends nothing and asks the node nothing. A store that cannot be
            // read parks forwarding rather than reading as "nothing configured".
            _forwardStore = new ForwardStore(_dir);
            _forward = new ForwardEngine(_rpc, _forwardStore,
                () => string.IsNullOrEmpty(_addressWallet) ? WALLET_MAIN : _addressWallet,
                (title, body, important) => Balloon(title, body, important),
                () => OnForwardChanged());

            BuildMenu();

            _icon.Icon = _iconIdle;
            _icon.Text = "PCoin Miner - starting";
            _icon.Visible = true;
            _icon.DoubleClick += (s, e) => ShowWindow();

            // Bring the node up (and resume the saved mining mode) off the UI
            // thread: bitcoind can take a few seconds to become responsive.
            var t = new Thread(Startup) { IsBackground = true };
            t.Start();

            // One second, but see Refresh(): a closed window only polls every
            // third tick, which is the interval this app has always used.
            _timer.Interval = 1000;
            _timer.Tick += (s, e) => Refresh();
            _timer.Start();

            StartShowListener();

            // A first look ~40 s in: late enough that it never competes with
            // getting the node up, early enough that someone who opens the menu
            // to see why their miner is odd already has the answer.
            var upd = new System.Windows.Forms.Timer { Interval = 40000 };
            upd.Tick += (s, e) =>
            {
                upd.Interval = (int)(UPDATE_CHECK_HOURS * 60 * 60 * 1000)
                             + _jitter.Next(0, UPDATE_JITTER_MINUTES * 60 * 1000);
                CheckUpdatesInBackground(true);
            };
            upd.Start();

            // Launched by a person, so show the window. Autostart passes
            // --minimized and lands here with minimized=true, because a window
            // appearing on every sign-in is a different product.
            if (!minimized) ShowWindow();
        }

        /**
         * Wait for a second copy of the app to ask us to show ourselves.
         *
         * The wait is on a background thread and the response is marshalled onto
         * the UI thread through _sync: touching a WPF window from the waiting
         * thread would throw, and the failure would be invisible because nobody
         * is watching this thread's exceptions.
         */
        void StartShowListener()
        {
            EventWaitHandle ev;
            try
            {
                // AutoReset: each request is consumed by exactly one wait, so two
                // rapid double-clicks cannot leave the event permanently signalled.
                // World-allow ACL so a copy at a different integrity level (a
                // non-elevated double-click vs the elevated autostart) can still
                // open it to hand over -- matching the Global\ mutex above.
                var esec = new EventWaitHandleSecurity();
                esec.AddAccessRule(new EventWaitHandleAccessRule(
                    new SecurityIdentifier(WellKnownSidType.WorldSid, null),
                    EventWaitHandleRights.FullControl, AccessControlType.Allow));
                bool evCreated;
                ev = new EventWaitHandle(false, EventResetMode.AutoReset, Program.SHOW_EVENT, out evCreated, esec);
            }
            catch (Exception ex)
            {
                // Losing this costs the "activate the running copy" behaviour and
                // nothing else, so it must never stop the miner from starting.
                Program.Note("show-listener unavailable: " + ex.Message);
                return;
            }

            var t = new Thread(() =>
            {
                for (; ; )
                {
                    try
                    {
                        ev.WaitOne();
                        _sync.BeginInvoke((Action)(() => ShowWindow()), null);
                    }
                    catch { return; }
                }
            }) { IsBackground = true, Name = "pcoin-show-listener" };
            t.Start();
        }

        // ---------- settings ----------

        void LoadConfig()
        {
            try
            {
                if (!File.Exists(_cfgPath)) return;
                bool saysWhoChose = false;
                foreach (var line in File.ReadAllLines(_cfgPath))
                {
                    int eq = line.IndexOf('=');
                    if (eq <= 0) continue;
                    string k = line.Substring(0, eq).Trim();
                    string v = line.Substring(eq + 1).Trim();
                    if (k == "address") _address = v;
                    else if (k == "addresswallet") _addressWallet = v;
                    else if (k == "poolurl")
                    {
                        string cleaned = CleanPoolEndpoint(v);
                        _poolUrl = IsValidPoolEndpoint(cleaned) ? cleaned : "";
                    }
                    else if (k == "seedprompt") _seedDeclined = v == "declined";
                    else if (k == "fastmode") _fastMode = v == "1";
                    else if (k == "autostart") _autostartPref = v != "0";
                    else if (k == "datadir") _datadir = v;
                    else if (k == "optimal") { int o; if (int.TryParse(v, out o)) _optimalThreads = o; }
                    else if (k == "hashrate")
                    {
                        double hr;
                        if (double.TryParse(v, NumberStyles.Float, CultureInfo.InvariantCulture, out hr) && hr > 0)
                            _measuredHps = hr;
                    }
                    else if (k == "soloprompt") _soloAsked = v == "asked";
                    else if (k == "cores")
                    {
                        int c;
                        if (int.TryParse(v, out c) && c >= 0) { _chosenCores = c; saysWhoChose = true; }
                    }
                    else if (k == "percent")
                    {
                        int p;
                        if (int.TryParse(v, out p)) { _percent = p; _mining = p > 0; }
                    }
                    else if (k == "threads")
                    {
                        // Older config: a raw thread count. Convert once.
                        int t;
                        if (int.TryParse(v, out t))
                        {
                            _mining = t > 0;
                            _percent = t > 0
                                ? Math.Max(10, Math.Min(100, (int)Math.Round(t * 100.0 / Math.Max(1, _cores))))
                                : DEFAULT_PERCENT;
                        }
                    }
                }
                if (!saysWhoChose) _chosenCores = Cpu.PickedBefore(_percent, _optimalThreads, _cores);
                // Also while mining is off (percent=0): "Start mining" then starts with it.
                if (_chosenCores > 0) _percent = Cpu.PercentForThreads(_chosenCores, _cores);
                else if (_percent <= 0) _percent = AutomaticPercent();
            }
            catch { /* a broken config must not stop the app starting */ }
        }

        void SaveConfig()
        {
            // One at a time, each with the values of its own moment: the end of a
            // measurement must not write an older level over a choice.
            lock (_levelGate) try
            {
                // Whole or not at all: this file holds the payout address and
                // the data folder, and a half-written one starts a second,
                // empty node somewhere else.
                StateFile.Write(_cfgPath,
                    "address=" + _address + "\r\n" +
                    "addresswallet=" + _addressWallet + "\r\n" +
                    "poolurl=" + _poolUrl + "\r\n" +
                    "datadir=" + _datadir + "\r\n" +
                    "percent=" + (_mining ? _percent : 0).ToString(CultureInfo.InvariantCulture) + "\r\n" +
                    "cores=" + _chosenCores.ToString(CultureInfo.InvariantCulture) + "\r\n" +
                    "optimal=" + _optimalThreads.ToString(CultureInfo.InvariantCulture) + "\r\n" +
                    // Empty rather than 0 when nothing has been measured:
                    // "hashrate=0" is a claim about this machine, and an absent
                    // value is the truth, which is that nobody knows yet.
                    "hashrate=" + (_measuredHps > 0
                        ? _measuredHps.ToString("0.###", CultureInfo.InvariantCulture) : "") + "\r\n" +
                    "seedprompt=" + (_seedDeclined ? "declined" : "") + "\r\n" +
                    "soloprompt=" + (_soloAsked ? "asked" : "") + "\r\n" +
                    "fastmode=" + (_fastMode ? "1" : "0") + "\r\n" +
                    "autostart=" + (_autostartPref ? "1" : "0") + "\r\n");
            }
            catch { }
        }

        // ---------- menu ----------

        void BuildMenu()
        {
            var menu = new ContextMenuStrip();
            // The window first, in bold: it is the default action for a
            // double-click, and everything below is a shortcut into it.
            var open = new ToolStripMenuItem("Open PCoin Miner", null, (s, e) => ShowWindow())
            {
                Font = new Font(SystemFonts.MenuFont, FontStyle.Bold)
            };
            menu.Items.Add(open);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(_miStatus);
            menu.Items.Add(_miChain);
            menu.Items.Add(_miEarned);
            menu.Items.Add(_miBackedUp);
            menu.Items.Add(_miOldWallet);
            menu.Items.Add(_miForward);
            menu.Items.Add(_miForwardTo);
            menu.Items.Add(_miForwardLast);
            // No "I received it" item: forwarding arms itself once the node
            // confirms the test payment. See ForwardEngine's arming block for
            // what that trades away.
            menu.Items.Add(new ToolStripSeparator());

            _miOff = new ToolStripMenuItem("Not mining", null, (s, e) => SetMode(0));
            menu.Items.Add(_miOff);
            // Built from THREAD COUNTS, not from fixed percentages. Five
            // percentages left most counts unreachable on anything above four
            // cores -- on 16 cores you could not ask for a single thread,
            // because 10% of 16 rounds to 2. Reported by a miner who wanted a
            // count the menu simply did not offer.
            //
            // PercentForThreads round-trips: it returns a percentage that
            // ThreadsFor() maps back to exactly this count, so the label and
            // the miner cannot disagree. Everything downstream still speaks
            // percentages -- SetMode, pcoin-tray.cfg and _miPercent are
            // untouched.
            foreach (int n in ThreadChoices(_cores))
            {
                int threads = n;                                  // capture
                int pct = Cpu.PercentForThreads(threads, _cores); // capture
                var item = new ToolStripMenuItem(
                    string.Format(CultureInfo.InvariantCulture,
                                  threads == _cores
                                      ? "Mine with all {0} cores  ({1}%)"
                                      : "Mine with {0} of " + _cores + " cores  ({1}%)",
                                  threads, pct),
                    null, (s, e) => PickCores(pct, true));
                _miPercent[pct] = item;
                menu.Items.Add(item);
            }
            _miOptimal = new ToolStripMenuItem("", null, (s, e) => PickAutomatic(true)) { Visible = false };
            menu.Items.Add(_miOptimal);

            menu.Items.Add(new ToolStripSeparator());
            // No "copy the phrase" anywhere. Copying an address is fine - an
            // address is public - and copying twelve words is not.
            _miPhrase = new ToolStripMenuItem("Recovery phrase...", null, (s, e) => OnRecoveryPhrase());
            menu.Items.Add(_miPhrase);
            _miMigratePq = new ToolStripMenuItem("Quantum-Resistant (pc1z): pre-activation", null, (s, e) => OnMigratePq()) { Enabled = false };
            menu.Items.Add(_miMigratePq);
            menu.Items.Add(new ToolStripMenuItem("Forward my coins...", null, (s, e) => OpenForwardSettings()));
            menu.Items.Add(new ToolStripMenuItem("Copy payout address", null, (s, e) =>
            {
                if (!string.IsNullOrEmpty(_address)) Clipboard.SetText(_address);
            }));
            // One switch for BOTH autostart mechanisms. Task Manager only
            // shows the Startup shortcut, so before this existed a person who
            // turned it off there watched the app come back every sign-in and
            // had no way to tell why.
            _miAutostart = new ToolStripMenuItem("Start with Windows", null, (s, e) => OnToggleAutostart());
            menu.Items.Add(_miAutostart);
            // Version first, so "what have I got" and "is there more" sit
            // together. The label carries the answer: nobody should have to
            // click a thing called "Check for updates" to find out they are
            // fine.
            _miUpdate = new ToolStripMenuItem("Check for updates...", null, (s, e) => OnUpdateClicked());
            menu.Items.Add(_miUpdate);
            menu.Items.Add(new ToolStripMenuItem("Open PCoin folder", null, (s, e) =>
            {
                try { Process.Start("explorer.exe", _dir); } catch { }
            }));
            menu.Items.Add(new ToolStripMenuItem("What is this?", null, (s, e) => ShowAbout()));
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("Uninstall PCoin...", null, (s, e) => OnUninstall()));
            menu.Items.Add(new ToolStripMenuItem("Stop mining and exit", null, (s, e) => Quit()));

            // Read the real state when the menu opens rather than trusting a
            // remembered one: both mechanisms can be changed from outside this
            // app, and a tick that lies is the whole bug.
            menu.Opening += (s, e) =>
            {
                try { _miAutostart.Checked = Autostart.IsEnabled(); } catch { }
                try { MarkUpdate(); } catch { }
            };

            _icon.ContextMenuStrip = menu;
        }

        // ---------- updates ----------

        //! Paint the menu item from what we currently believe, without ever
        //! blocking the UI on a network read. Unknown says so rather than
        //! borrowing "up to date", which is the answer people act on.
        void MarkUpdate()
        {
            if (_miUpdate == null) return;
            switch (_update.State)
            {
                case UpdateState.Available:
                    _miUpdate.Text = "Update to " + _update.Latest + " (you have " + Build.Version + ")...";
                    _miUpdate.Font = new Font(SystemFonts.MenuFont, FontStyle.Bold);
                    break;
                case UpdateState.UpToDate:
                    _miUpdate.Text = "Up to date (" + Build.Version + ") - check again";
                    _miUpdate.Font = SystemFonts.MenuFont;
                    break;
                default:
                    _miUpdate.Text = "Check for updates... (you have " + Build.Version + ")";
                    _miUpdate.Font = SystemFonts.MenuFont;
                    break;
            }
        }

        //! The quiet check. Runs off the UI thread, at most once every
        //! UPDATE_CHECK_HOURS, and NEVER pops anything up on its own -- an app that
        //! interrupts you to talk about itself is the thing people turn off.
        //! It only changes the label, and balloons once when the answer first
        //! becomes "there is one".
        void CheckUpdatesInBackground(bool announce)
        {
            // Slightly under the interval, so a jittered tick is never thrown
            // away by the very throttle that is meant to stop RUNAWAY checks.
            // The throttle exists for repeated menu-adjacent calls, not for the
            // timer, and the two must not fight.
            if ((DateTime.UtcNow - _lastUpdateCheck).TotalHours < UPDATE_CHECK_HOURS * 0.9) return;
            _lastUpdateCheck = DateTime.UtcNow;
            var t = new Thread(() =>
            {
                var info = Updates.Check();
                _sync.BeginInvoke((Action)(() =>
                {
                    bool isNew = info.State == UpdateState.Available
                              && _update.State != UpdateState.Available;
                    _update = info;
                    MarkUpdate();
                    PushUpdateToWindow();
                    if (announce && isNew)
                        Balloon("PCoin " + info.Latest + " is available",
                                "You have " + Build.Version + ". Right-click the PCoin icon to update.",
                                false);
                }), null);
            })
            { IsBackground = true, Name = "pcoin-update-check" };
            t.Start();
        }

        //! Mirror the update state into the main window. Safe to call before the
        //! window exists -- ShowWindow pushes again on creation.
        void PushUpdateToWindow()
        {
            if (_window == null) return;
            try
            {
                _window.ShowUpdate(_update.State == UpdateState.Available ? _update.Latest : "",
                                   Build.Version);
            }
            catch { /* a UI problem must never take the miner down */ }
        }

        void OnUpdateClicked()
        {
            // Clicking is an explicit ask, so the six-hour throttle does not
            // apply and the answer is fetched now, on this thread, with the
            // cursor showing why the menu paused.
            UpdateInfo info;
            try
            {
                Cursor.Current = Cursors.WaitCursor;
                info = Updates.Check();
            }
            finally { Cursor.Current = Cursors.Default; }

            _update = info;
            _lastUpdateCheck = DateTime.UtcNow;
            MarkUpdate();
            PushUpdateToWindow();

            if (info.State == UpdateState.Unknown)
            {
                MessageBox.Show(
                    "Could not tell whether there is a newer version: " + info.Detail + "." +
                    Environment.NewLine + Environment.NewLine +
                    "You have " + Build.Version + ". This is not a failure of PCoin itself " +
                    "and nothing has changed; try again later, or see pc.am/download.",
                    "PCoin Miner", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            if (info.State == UpdateState.UpToDate)
            {
                MessageBox.Show(
                    "You have the newest version (" + Build.Version + ").",
                    "PCoin Miner", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            if (MessageBox.Show(
                    "PCoin " + info.Latest + " is available. You have " + Build.Version + "." +
                    Environment.NewLine + Environment.NewLine +
                    "The installer will close PCoin, replace it and start it again. Your wallet " +
                    "and settings are not touched - the recovery phrase lives in a separate file " +
                    "the installer never rewrites." + Environment.NewLine + Environment.NewLine +
                    "Update now?",
                    "PCoin Miner", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
                return;

            RunUpdater();
        }

        //! Hand the job to the SAME installer pc.am tells everyone to run, in a
        //! visible window. Not a bespoke download-and-swap path: that would be a
        //! second updater to get wrong, and this one already verifies the zip
        //! against a pinned SHA-256, keeps the payout address and thread count,
        //! and refuses on a mismatch.
        //!
        //! The window stays visible on purpose. This stops the tray and starts
        //! a new one, and doing that behind a silent background process is
        //! indistinguishable from a crash.
        //!
        //! THIS APP KEEPS MINING MEANWHILE. install.ps1 closes it, and only once
        //! the new version is downloaded and verified. It used to quit here, so
        //! an update that failed for any reason left a PC that had stopped
        //! earning. Being closed from outside is safe: every state file is
        //! replaced in one step (StateFile.Write).
        void RunUpdater()
        {
            try
            {
                if (_updater != null && !_updater.HasExited) return;    // its window is still open
                string data = _rpc.DataDir;
                var psi = new ProcessStartInfo("powershell.exe",
                    Updates.InstallerArguments(_dir, Directory.Exists(data) ? Path.GetFullPath(data) : null))
                {
                    UseShellExecute = true,
                    WindowStyle = ProcessWindowStyle.Normal
                };
                _updater = Process.Start(psi);
            }
            catch (Exception ex)
            {
                MessageBox.Show("Could not start the updater: " + ex.Message +
                                Environment.NewLine + Environment.NewLine +
                                "You can update by hand from pc.am/download.",
                                "PCoin Miner", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        //! Toggle autostart, then SAY WHAT ACTUALLY HAPPENED. Removing the
        //! scheduled task can need elevation, and reporting a success we did
        //! not verify is exactly what made the original bug invisible.
        void OnToggleAutostart()
        {
            bool on = Autostart.IsEnabled();
            string msg;
            AutostartResult r = on ? Autostart.Disable(out msg) : Autostart.Enable(out msg);

            bool nowOn = Autostart.IsEnabled();
            _miAutostart.Checked = nowOn;

            // Persist the INTENT. install.ps1 reads this on every upgrade and
            // will not recreate either mechanism when it is 0 -- otherwise the
            // next upgrade quietly switches it back on, which is the same class
            // of bug as the -Threads one that installer already warns about.
            _autostartPref = nowOn;
            SaveConfig();

            if (r == AutostartResult.TaskRemains)
            {
                MessageBox.Show(
                    "PCoin will no longer start with Windows." + Environment.NewLine + Environment.NewLine +
                    "Windows would not let the scheduled task be removed without administrator " +
                    "rights, so it is still there and will still fire at sign-in — but PCoin now " +
                    "closes again immediately when it does, so you will not see it." + Environment.NewLine + Environment.NewLine +
                    "To remove the task itself, an administrator can run:" + Environment.NewLine + Environment.NewLine +
                    "    schtasks /delete /tn " + Autostart.TaskName + " /f",
                    "PCoin Miner", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            else if (r == AutostartResult.Done && nowOn != on)
            {
                Balloon("PCoin Miner",
                        nowOn ? "PCoin will start when you sign in."
                              : "PCoin will no longer start by itself. Mining carries on until you close it.",
                        false);
            }
            else if (r == AutostartResult.Failed)
            {
                MessageBox.Show("Could not change this: " + msg, "PCoin Miner",
                                MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            else if (!string.IsNullOrEmpty(msg))
            {
                Balloon("PCoin Miner", msg, false);
            }
        }

        void MarkMode()
        {
            _miOff.Checked = !_mining;
            foreach (var kv in _miPercent) kv.Value.Checked = _mining && kv.Key == _percent;
            if (_miOptimal != null)
            {
                bool atBest = _mining && _chosenCores == 0 && ThreadsFor(_percent) == _optimalThreads;
                _miOptimal.Visible = _optimalThreads > 0 || _chosenCores > 0;
                _miOptimal.Enabled = !atBest;
                _miOptimal.Text = _optimalThreads <= 0
                    ? "Automatic: measure and use the fastest number"
                    : string.Format(CultureInfo.InvariantCulture,
                                    atBest ? "✓ Automatic: {0} cores, the fastest here"
                                           : "Automatic: use the fastest, {0} cores", _optimalThreads);
            }
        }

        // ---------- node control ----------

        void Startup()
        {
            EnsureNode();

            // Fast mode is ON by default, so startup has to carry the same
            // safety net the checkbox has had since v1.2.4.
            //
            // -randomxfastmode is a node option, and Core exits on an option it
            // does not recognise. A tray that is newer than the bitcoind.exe
            // beside it -- someone who copied PCoinTray.exe over an older
            // install -- would otherwise get a node that never starts, with the
            // cause invisible and no way to reach the checkbox to undo it,
            // because the window shows "the node is not answering" either way.
            // Turning the default off and trying once more cannot leave the
            // machine worse than it started, and it mines in light mode instead
            // of not at all.
            // THE DOWNGRADE USED TO BE PERMANENT, AND THAT COST REAL HASH RATE.
            // This wrote fastmode=0 to the config on the FIRST failure of any
            // kind. One transient stumble and the machine mined in light mode
            // for ever, at roughly an eighth of its rate, silently. On
            // 2026-09-12 it hit three of seven machines in one upgrade round:
            // the previous bitcoind was still shutting down, EnsureNode timed
            // out waiting for it, and fast mode was disabled on boxes whose
            // nodes support it perfectly well. One of them sat at 215 H/s
            // against a measured 1890 until it was found by hand.
            //
            // The safety net itself is still right - a tray newer than its
            // bitcoind must not leave a node that never starts. What was wrong
            // is that it could not tell "this node rejects the option" from "the
            // node did not come up just now", and treated both as proof.
            // _nodeFail carries that distinction now: only Exited means the
            // process we started quit by itself, which is how Core refuses an
            // unknown argument.
            if (!_nodeUp && _fastMode)
            {
                NodeStartFail why = _nodeFail;
                Program.Note("startup: node did not start with fast mode (" + why + "), retrying without it");
                _fastModeSuspended = true;        // session only; never written
                EnsureNode();

                OptionSupport support = ProbeFastModeOption();
                if (_nodeUp && FastModeFallback.ProvesUnsupported(why, support))
                {
                    // Two independent facts agree: the process quit by itself
                    // with the flag, and the binary does not list the option.
                    // That is evidence, not a guess.
                    _fastMode = false;
                    _fastModeSuspended = false;
                    SaveConfig();
                    Program.Note("fast mode turned OFF in the config: this bitcoind does not support -randomxfastmode");
                }
                else
                {
                    // Unknown stays unknown. The preference is untouched, so the
                    // next start tries fast mode again and a transient failure
                    // costs one session instead of every session after it.
                    Program.Note("fast mode left ON in the config: start failed (" + why +
                                 ") but the binary reports the option " + support +
                                 " - not a rejected option, it will be retried next start");
                }
            }

            EnsureWalletLoaded();
            EnsurePhraseWallet();
            if (string.IsNullOrEmpty(_address)) _address = EnsureAddress();
            if (_mining) BeginCalibrationOrMine();
            SaveConfig();
            ForwardNodeReady();
            OfferPhraseSetup();
        }

        /**
         * Reconcile forwarding against the node that has just come up.
         *
         * An interrupted send has to be resolved before anything is allowed to
         * build, and that check has to happen against THIS node - a restart is
         * exactly the event that loses a mempool. Never throws: forwarding
         * failing must never stop this PC mining.
         */
        void ForwardNodeReady()
        {
            try
            {
                if (!_nodeUp) return;
                var loaded = _seed.LoadedWallets();
                // Null means the node could not be asked, which is not an empty
                // set. Passing an empty one would make reconciliation throw with
                // "wallet not loaded", which is the correct outcome anyway: it
                // leaves forwarding unreconciled, so no build is permitted.
                var set = new HashSet<string>(StringComparer.Ordinal);
                if (loaded != null) foreach (var w in loaded) set.Add(w);
                _loadedWallets = set;
                _forward.OnNodeReady(set);
            }
            catch { }
        }

        /**
         * Load the phrase-backed wallet, if this machine has one.
         *
         * It is loaded in addition to whatever wallet was already here. Nothing
         * is created: a missing pcoin-hd wallet with a phrase on file means
         * something is wrong that a silent createwallet would only paper over.
         */
        void EnsurePhraseWallet()
        {
            if (!_nodeUp || _phrase == null || string.IsNullOrEmpty(_phrase.Wallet)) return;
            _seed.EnsureWallet(_phrase.Wallet, false, false);

            // Adopt the recorded payout address only when nothing is saved -
            // for instance after an upgrade blanked the config. A saved address
            // is the user's persisted intent and is never replaced from here.
            if (string.IsNullOrEmpty(_address) && !string.IsNullOrEmpty(_phrase.Address0))
            {
                _address = _phrase.Address0;
                _addressWallet = _phrase.Wallet;
                SaveConfig();
            }

            // Best-effort upgrade of existing BIP-84 wallet to also hold PQ v2
            // descriptors without changing the mining payout address.
            if (!_pqUpgradeAttempted)
            {
                _pqUpgradeAttempted = true;
                try
                {
                    if (!_seed.HasPqDescriptors(_phrase.Wallet) && SeedStore.Exists(_dir))
                    {
                        bool pqAct;
                        long pqH;
                        if (_seed.GetPqV2DeploymentInfo(out pqAct, out pqH))
                        {
                            var rec = SeedStore.Load(_dir);
                            if (rec != null && !string.IsNullOrEmpty(rec.Mnemonic))
                            {
                                var upg = _seed.EnsurePqDescriptors(rec.Mnemonic, false);
                                if (upg != null && upg.Ok && upg.PqReady && !string.IsNullOrEmpty(upg.PqAddress))
                                {
                                    _phrase.PqAddress0 = upg.PqAddress;
                                    try { PhraseInfo.Save(_dir, _phrase); } catch { }
                                }
                            }
                        }
                    }
                }
                catch { }
            }
        }

        /**
         * bitcoind does not open any wallet by itself, so the balance stays
         * invisible until something asks for it. That used to happen as a side
         * effect of EnsureAddress(), which is skipped once an address is saved
         * — so after an upgrade the node mined happily while reporting no
         * wallet at all. Load it explicitly, and ask the node to remember it so
         * a future restart does not depend on this app at all.
         *
         * LOAD ONLY. This used to call EnsureWallet(create:true) on every
         * startup, so wallet creation was a side effect of the app launching -
         * the exact pattern that was deliberately removed from the Android
         * NodeController. It did no damage today only because Core refuses
         * createwallet over an existing directory; on a machine that has
         * legitimately migrated to pcoin-hd it would silently manufacture an
         * empty "main", and it was one Core behaviour change away from being
         * dangerous. Creating a wallet is now something only the setup flow
         * does, deliberately, from a recovery phrase.
         */
        void EnsureWalletLoaded()
        {
            if (!_nodeUp) return;

            // Over the socket first, because "getwalletinfo" through bitcoin-cli
            // fails once more than one wallet is loaded - it has no way to know
            // which one is meant - and that failure used to read as "no wallet
            // is open".
            if (_seed.EnsureWallet(WALLET_MAIN, false, false) == null) return;

            if (Cli("getwalletinfo") != null) return;   // already open
            Cli("loadwallet \"main\" true");            // true => load on startup
        }

        /**
         * Why the last EnsureNode() failed to bring a node up.
         *
         * Only ONE of these is evidence that -randomxfastmode is unsupported:
         * Exited, where the process we started quit on its own. Core rejects an
         * unknown option by exiting immediately, so that is the signature the
         * fast-mode safety net was written for. Every other value is a
         * transient condition that says nothing about the flag.
         */
        internal enum NodeStartFail
        {
            None,
            AlreadyRunningNoRpc,   // a bitcoind was already there and never answered
            SpawnFailed,           // could not even start the process
            Exited,                // we started it and it quit by itself
            Timeout                // started, still alive, RPC never answered
        }

        NodeStartFail _nodeFail = NodeStartFail.None;

        /**
         * Fast mode is off for THIS SESSION ONLY, after a start failure that
         * did not implicate the flag.
         *
         * Kept apart from _fastMode on purpose. _fastMode is the persisted
         * PREFERENCE and SaveConfig writes it; this one is never written, so a
         * transient stumble cannot outlive the process. Everything that decides
         * whether the node actually gets -randomxfastmode reads FastModeActive,
         * not _fastMode, so the display never claims fast mode while the node
         * is running in light mode.
         */
        bool _fastModeSuspended;

        bool FastModeActive { get { return _fastMode && !_fastModeSuspended; } }

        /**
         * When a failed fast-mode start is evidence about the OPTION rather
         * than about the moment. Pure, so it can be checked with vectors.
         */
        //! What the node BINARY says about an option, which is a different
        //! question from what one start attempt did.
        internal enum OptionSupport
        {
            Unknown,   // we could not ask - resolves nothing
            Present,   // -help lists it
            Absent     // -help ran and did not list it
        }

        internal static class FastModeFallback
        {
            public static bool ProvesUnsupported(NodeStartFail why, OptionSupport support)
            {
                // An exit is NOT proof on its own, and believing it was cost
                // office02 its fast mode on 2026-09-12. Core also exits
                // immediately when another bitcoind holds the data directory
                // lock - which is exactly what an upgrade produces, and is the
                // very failure this fallback was written to survive. The two
                // are indistinguishable from the exit alone.
                //
                // So the exit only says "something was wrong with this start".
                // WHETHER the option exists is answered by the binary itself,
                // and only when both agree do we persist anything. Unknown
                // resolves nothing (doc/ENGINEERING-INVARIANTS.md).
                return why == NodeStartFail.Exited && support == OptionSupport.Absent;
            }
        }

        //! Does this bitcoind know -randomxfastmode? Core lists every option it
        //! recognises in -help and answers in well under a second, so this is a
        //! direct answer where the exit code was only a correlation.
        //!
        //! Cached: the binary cannot change under a running tray, and an
        //! upgrade restarts the app.
        OptionSupport _fastModeOption = OptionSupport.Unknown;
        OptionSupport ProbeFastModeOption()
        {
            if (_fastModeOption != OptionSupport.Unknown) return _fastModeOption;
            try
            {
                var psi = new ProcessStartInfo(NodeExe(), "-help")
                {
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    WorkingDirectory = _dir
                };
                using (var p = Process.Start(psi))
                {
                    // Read BEFORE waiting: -help fills the pipe buffer and a
                    // WaitForExit first would deadlock on a full pipe.
                    string text = p.StandardOutput.ReadToEnd() + p.StandardError.ReadToEnd();
                    p.WaitForExit(20000);
                    _fastModeOption = text.IndexOf("randomxfastmode", StringComparison.OrdinalIgnoreCase) >= 0
                        ? OptionSupport.Present
                        : OptionSupport.Absent;
                }
            }
            catch
            {
                // Could not ask. That is not a "no" - leave it Unknown so the
                // preference is never turned off on the strength of a failure
                // to measure.
                _fastModeOption = OptionSupport.Unknown;
            }
            return _fastModeOption;
        }

        /*
         * Is a node already using OUR data directory?
         *
         * This replaces `Process.GetProcessesByName("bitcoind").Length > 0`,
         * which matched ANY bitcoind on the machine -- including PCoinWallet's,
         * which runs on its own datadir and its own port 9543. On a PC where
         * the wallet started first, that made EnsureNode wait five minutes for
         * an answer on 9443 the wallet's node could never give, then return
         * without ever spawning. The miner did not mine at all, permanently,
         * and ReviveNode could not recover it because it asked the same
         * question. Miner-first was harmless; wallet-first was fatal. Which app
         * the user happened to open first decided whether mining worked.
         *
         * The danger the old check guarded is real and is kept: two bitcoinds
         * on ONE data directory corrupt it, and Core answers no RPC while it
         * loads, so spawning a second during a slow start can cost a wallet.
         * That hazard is datadir-shaped, not machine-shaped, so this asks about
         * the data directory instead -- the same question Core itself asks.
         */
        /*
         * Where bitcoind.exe actually is.
         *
         * The published miner zip unpacks as
         *     pcoin-1.4.28/PCoinTray.exe
         *     pcoin-1.4.28/bin/bitcoind.exe
         * and every lookup in this file used to be Path.Combine(_dir,
         * "bitcoind.exe") -- next to the tray and nowhere else. So anybody who
         * unzipped the release and ran PCoinTray.exe got a tray that could not
         * find its node, and the only way to make it work was to copy the
         * contents of bin\ up a level by hand.
         *
         * Reported in the group on 2026-09-13: "the files in bin folder, always
         * has to copy and paste where miner exe is. Or it doesn't work." Exactly
         * right, and reproducible straight from the published artifact.
         *
         * install.ps1 flattens the two together, which is why this was invisible
         * to anyone who used the installer -- and why the zip, which the site
         * also offers, was broken on its own terms.
         *
         * PCoinWallet.FindNodeExe has had this fallback all along. Same layout,
         * same zip shape, same fix.
         */
        string NodeExe()
        {
            string a = Path.Combine(_dir, "bitcoind.exe");
            if (File.Exists(a)) return a;
            string b = Path.Combine(Path.Combine(_dir, "bin"), "bitcoind.exe");
            if (File.Exists(b)) return b;
            return a;        // report the expected place when it is nowhere
        }

        /**
         * THE SAME FALLBACK, FOR THE OTHER BINARY. THIS ONE WAS MISSED, AND IT
         * COST A USER THEIR WHOLE INSTALL.
         *
         * The comment above was written for bitcoind.exe and says "every lookup
         * in this file used to be Path.Combine(_dir, ...)". NodeExe() was given
         * the bin\ fallback; Cli() was not, and kept
         * Path.Combine(_dir, "bitcoin-cli.exe").
         *
         * That split the app in half without breaking it visibly, because the
         * two halves use different transports. Every READ goes over HTTP
         * (_rpc.Call) and kept working perfectly: height, difficulty, peers,
         * "mining: false" -- all correct, all on screen. Every WRITE goes
         * through this process -- startmining, startpoolmining, stopmining,
         * loadwallet -- and Process.Start threw FileNotFound, which Cli()
         * catches and reports as null, which every caller treats as "the call
         * failed" and nothing reports to anybody.
         *
         * So the tray sat on "Starting the miner" and "- - H/s" for ever, next
         * to a healthy synced node, issuing a start it could not deliver.
         * Reported 2026-09-20 with two screenshots and the exact words "I have
         * to run the command manually via the command line before the app
         * displays the hash rate" -- which is precisely right: the user's own
         * bin\bitcoin-cli.exe works, because they ran the one that exists.
         *
         * Reproduced from the published v1.4.34 zip on 2026-09-20: unzip, set a
         * payout address, mining on -- 100 seconds of mining=false, threads=0,
         * then one hand-run startpoolmining and 75 of 75 samples hashing at
         * ~2,000 H/s with the tray happily displaying it.
         */
        string CliExe()
        {
            string a = Path.Combine(_dir, "bitcoin-cli.exe");
            if (File.Exists(a)) return a;
            string b = Path.Combine(Path.Combine(_dir, "bin"), "bitcoin-cli.exe");
            if (File.Exists(b)) return b;
            return a;
        }

        bool NodeOwnsOurDatadir()
        {
            string dd = string.IsNullOrEmpty(_datadir) ? RpcClient.DefaultDataDir() : _datadir;

            // 1. The lock Core holds while it owns a datadir. On Windows an
            //    open with FileShare.None fails while any process holds it.
            try
            {
                string lk = Path.Combine(dd, ".lock");
                if (File.Exists(lk))
                {
                    try
                    {
                        using (new FileStream(lk, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
                        {
                        }
                    }
                    catch (IOException)
                    {
                        return true;            // somebody is holding it
                    }
                }
            }
            catch { }

            // 2. A bitcoind running from OUR directory. Catches the case where
            //    the lock could not be read, and cannot be fooled by another
            //    install because it compares the whole path.
            try
            {
                string mine = NodeExe();
                foreach (var p in Process.GetProcessesByName("bitcoind"))
                {
                    try
                    {
                        if (string.Equals(p.MainModule.FileName, mine,
                                          StringComparison.OrdinalIgnoreCase))
                            return true;
                    }
                    catch { }   // another user's process: not ours to judge
                }
            }
            catch { }

            return false;
        }

        void EnsureNode()
        {
            _nodeFail = NodeStartFail.None;
            if (Cli("getblockcount") != null) { _nodeUp = true; return; }

            // RPC silence does not mean there is no node.
            //
            // Core answers nothing useful while it loads, and after an unclean
            // shutdown that includes a full wallet rescan - minutes, not
            // seconds. Starting a second bitcoind then is pointless (it dies on
            // the data directory lock) and would mark this app as the node's
            // owner, so it would try to shut down a node it never started.
            // Wait for the one that is already there instead.
            bool already = NodeOwnsOurDatadir();
            if (already)
            {
                for (int i = 0; i < 300; i++)
                {
                    if (Cli("getblockcount") != null) { _nodeUp = true; return; }
                    if (!NodeOwnsOurDatadir()) break;
                    Thread.Sleep(1000);
                }
                // A node that was already here and never answered says NOTHING
                // about our arguments - we never got to pass any. This is the
                // case that fires during an upgrade, while the previous
                // bitcoind is still shutting down.
                _nodeFail = NodeStartFail.AlreadyRunningNoRpc;
                return;
            }

            try
            {
                // NOTE: -daemon/-daemonwait are Unix-only; on Windows bitcoind
                // always runs in the foreground. Start it as a hidden child
                // process instead and poll until RPC answers.
                var psi = new ProcessStartInfo(NodeExe(), NodeArgs())
                {
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WorkingDirectory = _dir
                };
                _node = Process.Start(psi);
                _startedNode = true;
            }
            catch { _nodeFail = NodeStartFail.SpawnFailed; return; }
            // As low as before: the miner must not slow down what the PC is used for.
            try { if (Program.NodePriority != ProcessPriorityClass.Normal) _node.PriorityClass = Program.NodePriority; }
            catch { }

            for (int i = 0; i < 90; i++)
            {
                if (Cli("getblockcount") != null) { _nodeUp = true; return; }
                if (_node != null && _node.HasExited)
                {
                    // It quit on its own. Core exits immediately on an option it
                    // does not recognise, so THIS is the one failure that can
                    // implicate -randomxfastmode.
                    _nodeFail = NodeStartFail.Exited;
                    return;
                }
                Thread.Sleep(1000);
            }
            // Alive but silent: a slow disk, a big rescan, antivirus. Not an
            // argument problem.
            _nodeFail = NodeStartFail.Timeout;
        }

        //! Arguments applied to BOTH bitcoind and bitcoin-cli, so the two always
        //! agree about which datadir and network they are talking about.
        //!
        //! ONLY put an argument here if bitcoin-cli itself declares it. The two
        //! binaries have separate argument tables, and Core does not ignore an
        //! argument it does not know: bitcoin-cli exits 1 with "Error parsing
        //! command line arguments: Invalid parameter -x", which Cli() reads as
        //! "the call failed". A daemon-only flag added here therefore does not
        //! degrade one feature, it silently fails EVERY RPC the tray makes.
        string CommonArgs()
        {
            return string.IsNullOrEmpty(_datadir) ? "" : "-datadir=\"" + _datadir + "\"";
        }

        //! Arguments for bitcoind: everything above, plus the daemon-only flags.
        //!
        //! -randomxfastmode is registered by the node's SetupServerArgs and by
        //! nothing else, so it MUST NOT reach bitcoin-cli. It did until v1.3.6,
        //! and the result was that ticking "Fast mode" bricked the whole tray:
        //! every Cli() call exited 1, so _nodeUp could never become true, the
        //! "intent is on but the node is not hashing" recovery could never fire,
        //! ReviveNode() bailed out because bitcoind really was running, and
        //! startmining was never issued. The node sat there in perfect health,
        //! fast mode and all, mining NOTHING, while the tray showed "The PCoin
        //! node is not answering" -- and the node reported mining=false with an
        //! empty modereason, because a dataset nobody asked for has nothing to
        //! say for itself. That cost a full evening to find; keep the split.
        //!
        //! Mining-only. The verification path stays in light mode whatever this
        //! says, so the worst case of getting it wrong is a slower or a hungrier
        //! miner -- never a different view of the chain.
        string NodeArgs()
        {
            var args = CommonArgs();
            if (FastModeActive) args += " -randomxfastmode";
            return args;
        }

        string EnsureAddress()
        {
            // With a recovery phrase in use, the payout address comes from the
            // phrase - not from whichever wallet happens to answer first. This
            // is what stops an upgrade that blanks the config from quietly
            // moving mining rewards back into the wallet with no backup.
            if (_phrase != null && !string.IsNullOrEmpty(_phrase.Address0))
            {
                _addressWallet = _phrase.Wallet;
                return _phrase.Address0;
            }

            // Reuse an existing wallet if there is one; create it otherwise.
            if (Cli("loadwallet \"main\"") == null && Cli("getwalletinfo") == null)
            {
                Cli("createwallet \"main\"");
            }
            string a = Cli("getnewaddress \"mining\"");
            _addressWallet = WALLET_MAIN;
            return a == null ? "" : a.Trim();
        }

        void SetMode(int percent)
        {
            lock (_levelGate)
            {
                _tune = null;              // a deliberate choice wins over an in-flight auto-tune
                _mining = percent > 0;
                if (percent > 0) _percent = percent;
            }
            SaveConfig();
            MarkMode();
            var t = new Thread(OrderLevel) { IsBackground = true };
            t.Start();
        }

        //! Tells the node what is wanted at this moment, not what was wanted when the
        //! order was given: of two quick choices the last one counts, and in the middle
        //! of a measurement it is the number in test.
        void OrderLevel()
        {
            lock (_orderGate)
            {
                if (!_mining) { Order("stopmining"); return; }
                if (string.IsNullOrEmpty(_address)) _address = EnsureAddress();
                StartMining(Tuning && _tuneThreads > 0 ? _tuneThreads : ThreadsFor(_percent));
            }
        }

        //! Somebody picked a number of cores, in the window or in the menu. It holds
        //! until they pick another one or automatic again: over a restart, an update
        //! and "Stop mining". While mining is off, the window only writes it down.
        void PickCores(int percent, bool start)
        {
            _chosenCores = ThreadsFor(percent);
            if (start || _mining) { SetMode(percent); return; }
            _percent = percent;
            SaveConfig();
            MarkMode();
        }

        //! Back to automatic. The number that was measured last is used at once and
        //! the next start measures again; only a PC that was never measured does it now.
        void PickAutomatic(bool start)
        {
            _chosenCores = 0;
            _percent = AutomaticPercent();
            if (!start && !_mining) { SaveConfig(); MarkMode(); return; }
            if (_optimalThreads > 0) { SetMode(_percent); return; }
            _mining = true;
            SaveConfig();
            MarkMode();
            var t = new Thread(() =>
            {
                if (string.IsNullOrEmpty(_address)) _address = EnsureAddress();
                BeginCalibrationOrMine();
            })
            { IsBackground = true };
            t.Start();
        }

        //! The level while nobody picked one: the fastest that was measured here, and
        //! before the first measurement a guess for this CPU.
        int AutomaticPercent()
        {
            int n = _optimalThreads > 0 ? _optimalThreads : Cpu.Recommend(_cores, FastModeActive);
            return n > 0 ? Cpu.PercentForThreads(n, _cores) : DEFAULT_PERCENT;
        }

        //! Switch this PC between solo and pool. "" (or null) = solo; anything
        //! else is the pool host:port. Persists to the config and, if mining,
        //! restarts in the new mode -- StartMining branches on _poolUrl, so the
        //! same thread count now goes to (or leaves) the pool. Suggest-only: the
        //! app never calls this on its own, only when the user clicks Apply.
        internal static bool IsValidPoolEndpoint(string s)
        {
            if (string.IsNullOrEmpty(s)) return false;
            if (s.Length > 253) return false;
            // Allow optional stratum+tcp:// prefix stripped by caller, or plain host:port / [ipv6]:port.
            int colon = s.LastIndexOf(':');
            if (colon <= 0 || colon == s.Length - 1) return false;
            string host = s.Substring(0, colon);
            if (host.Length == 0 || host[0] == '-' || host[0] == '.' || host[host.Length - 1] == '-')
                return false;
            if (host[0] == '[' && host[host.Length - 1] != ']') return false;
            if (host[0] != '[' && host.IndexOf(':') >= 0) return false;
            string portStr = s.Substring(colon + 1);
            int port;
            if (!int.TryParse(portStr, NumberStyles.None, CultureInfo.InvariantCulture, out port) || port < 1 || port > 65535)
                return false;
            foreach (char c in host)
            {
                bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                          (c >= '0' && c <= '9') || c == '.' || c == '-' || c == '[' || c == ']' || c == ':';
                if (!ok) return false;
            }
            return true;
        }

        internal static string CleanPoolEndpoint(string raw)
        {
            string s = (raw ?? "").Trim();
            if (s.StartsWith("stratum+tcp://", StringComparison.OrdinalIgnoreCase))
                s = s.Substring("stratum+tcp://".Length).Trim();
            else if (s.StartsWith("tcp://", StringComparison.OrdinalIgnoreCase))
                s = s.Substring("tcp://".Length).Trim();
            s = s.TrimEnd('/');
            return s;
        }

        void SetPool(string url)
        {
            url = CleanPoolEndpoint(url);
            if (!string.IsNullOrEmpty(url) && !IsValidPoolEndpoint(url))
            {
                MessageBox.Show("Pool address must be host:port (for example pool.example.com:3333).",
                    "PCoin Miner", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (url == _poolUrl) return;              // no change
            _tune = null;                             // a mode change ends any in-flight tune
            _poolUrl = url;
            SaveConfig();
            if (_mining)
            {
                var t = new Thread(() =>
                {
                    lock (_orderGate)
                    {
                        if (string.IsNullOrEmpty(_address)) _address = EnsureAddress();
                        Order("stopmining");          // drop the old session cleanly first
                        Thread.Sleep(500);
                        if (!_mining) return;         // stopped in the meantime
                        // Restarts solo or pool, per _poolUrl.
                        if (_tuneOwed && !Tuning) { _tuneOwed = false; BeginCalibrationOrMine(); }
                        else OrderLevel();
                    }
                })
                { IsBackground = true };
                t.Start();
            }
        }

        //! Start mining -- solo, or for a pool when `poolurl` is set in the config.
        //!
        //! THE POOL BRANCH LIVES HERE, IN THE ONE FUNCTION EVERY CALLER GOES
        //! THROUGH, and that is the whole point. The tray re-issues mining from
        //! four places -- app start, node restart, the "intent is on but the node
        //! is not hashing" recovery, and the mode menu -- and every one of them
        //! calls this. Putting the branch anywhere else would leave a path that
        //! silently reverts the machine to solo, which is exactly what would have
        //! happened on the first reboot: the pool would look like it worked for a
        //! day and then quietly stop, with the balance frozen and nothing saying
        //! why.
        //!
        //! Note what is NOT sent: a ttl. The tray is the supervisor here and it
        //! is alive by definition when this runs; a dead-man's switch would only
        //! add a way for mining to stop while the tray still says it is on.
        void StartMining(int threads)
        {
            if (string.IsNullOrEmpty(_address)) return;
            string t = threads.ToString(CultureInfo.InvariantCulture);
            if (!string.IsNullOrEmpty(_poolUrl))
            {
                if (!IsValidPoolEndpoint(_poolUrl))
                {
                    Program.Note("refusing invalid pool endpoint in StartMining: " + _poolUrl);
                    return;
                }
                Order("startpoolmining \"" + _poolUrl + "\" \"" + _address + "\" " + t);
                return;
            }
            // SOLO NEEDS A SYNCED NODE; POOL DOES NOT. A pool miner works on the
            // block the pool hands it and cannot fork. A solo miner builds on
            // whatever tip its own node has, so mining before the chain has
            // caught up builds a competing fork (doc/ENGINEERING-INVARIANTS.md) -- which is why
            // install.ps1 has always installed with mining off and said the tray
            // waits for sync on its own. It did not: nothing on any of the eleven
            // paths into this function consulted _syncing, and the pool default
            // was the only thing hiding it. Refusing here is safe and
            // self-healing: intent stays on, and the "intent is on but the node
            // is not hashing" branch in Refresh calls this again every few
            // seconds until the node is ready.
            if (SoloBlockedBySync())
            {
                if (!_soloSyncWaitLogged)
                {
                    _soloSyncWaitLogged = true;
                    Program.Note(_haveChainInfo
                        ? "solo mining held back: the node is still syncing"
                        : "solo mining held back: the chain has not been read yet");
                }
                return;
            }
            _soloSyncWaitLogged = false;
            Order("startmining \"" + _address + "\" " + t);
        }

        // ---------- auto-calibration ----------
        //
        // Every start, benchmark a handful of thread counts (mining the whole
        // time) and settle on the fastest. RandomX fast mode collapses past the
        // point the 2 MiB scratchpads stop fitting in L3 -- on a 12C/24T i9,
        // 8 threads measured 2715 H/s and 24 threads 1125 -- so the best count is
        // a cache property this machine has to measure, not a slider default the
        // user will push to maximum. The measured optimum is remembered and shown
        // in the menu, where a click goes back to it.
        //
        // ONLY WHILE NOBODY PICKED A NUMBER (_chosenCores). A pick ends a running
        // measurement (SetMode), and since v1.5.2 no later start measures over it.

        void BeginCalibrationOrMine()
        {
            if (!_mining) return;          // stopped in the meantime
            if (_chosenCores > 0)
            {
                // Not even to find out what would be faster: that runs all cores for
                // a while, which is what somebody who picked two does not want.
                _calibDeferred = false;
                new Thread(OrderLevel) { IsBackground = true }.Start();
                return;
            }
            // Measure in fast mode on any multi-core CPU. On a hyperthreaded chip
            // the curve collapses past the L3/scratchpad peak; on a non-HT chip it
            // rises to a plateau. Either way BENCHMARKING beats a fixed default --
            // the earlier "non-HT has nothing to tune" was wrong, it just under-
            // provisioned those machines to 50%. Calibrate() centres its sweep on
            // Recommend() when that is known (HT) and on all cores otherwise.
            // A SOLO MACHINE CANNOT BE BENCHMARKED WHILE IT IS SYNCING. The sweep
            // starts mining at each candidate thread count and samples the rate;
            // with solo held back every sample is zero, so the tune reads
            // "1:0 3:0 4:0 5:0 6:0 -> best 6 (0 H/s)" and settles on nothing.
            // That is measured, not hypothetical -- it is what a fresh solo
            // install produced. Defer, and let the recovery tick start it once
            // the chain is current.
            if (string.IsNullOrEmpty(_poolUrl) && SoloBlockedBySync())
            {
                if (!_calibDeferred)
                {
                    _calibDeferred = true;
                    Program.Note("auto-tune deferred: solo cannot mine until the chain is current");
                }
                return;
            }
            _calibDeferred = false;
            if (FastModeActive && _cores > 1)
            {
                // Here and not in the thread: a choice made before it runs still ends it,
                // and of two clicks only the first begins one.
                var me = new object();
                lock (_levelGate)
                {
                    if (!_mining || _chosenCores > 0 || Tuning) return;
                    _tuneThreads = 0;
                    _tune = me;
                }
                new Thread(() => Calibrate(me)) { IsBackground = true }.Start();
            }
            else
            {
                new Thread(OrderLevel) { IsBackground = true }.Start();
            }
        }

        static double TrimmedMean(List<double> xs)
        {
            if (xs == null || xs.Count == 0) return 0;
            var s = new List<double>(xs); s.Sort();
            int drop = s.Count >= 6 ? 2 : (s.Count >= 3 ? 1 : 0);   // shed warm-up lows
            double sum = 0; int n = 0;
            for (int i = drop; i < s.Count; i++) { sum += s[i]; n++; }
            return n > 0 ? sum / n : 0;
        }

        void SetCalibStatus(string s)
        {
            // Just set the field; the 1 s status timer renders it. Calling Refresh
            // from here would poll re-entrantly for no benefit on a ~15 s dwell.
            _calibStatus = s;
        }

        //! One order of the measurement. False: somebody chose in the meantime, it is over.
        bool TuneStart(object me, int threads)
        {
            lock (_orderGate)
            {
                if (_tune != me) return false;
                _tuneThreads = threads;
                StartMining(threads);
                return true;
            }
        }

        //! The measurement is done. False: it had been taken away before.
        bool EndTune(object me)
        {
            lock (_levelGate)
            {
                if (_tune != me) return false;
                _tune = null;
                return true;
            }
        }

        void Calibrate(object me)
        {
            try
            {
                if (string.IsNullOrEmpty(_address)) _address = EnsureAddress();
                if (string.IsNullOrEmpty(_address)) return;

                // Candidates: dense around the cache heuristic, with a low anchor
                // and all-cores to bracket the peak from both sides.
                int h = Cpu.Recommend(_cores, FastModeActive);
                if (h <= 0) h = _cores;
                var set = new SortedSet<int>();
                foreach (int d in new[] { -2, -1, 0, 1, 2, 4 })
                {
                    int n = h + d;
                    if (n >= 1 && n <= _cores) set.Add(n);
                }
                set.Add(Math.Max(1, _cores / 4));
                set.Add(Math.Max(1, _cores / 2));   // covers non-HT peaks below all-cores
                set.Add(_cores);
                var candidates = new List<int>(set);

                // Mine at the heuristic while the 2 GiB fast-mode dataset builds --
                // measuring during the build would read slow light-mode rates.
                if (!TuneStart(me, h)) return;
                SetCalibStatus("Auto-tuning: preparing...");
                // Whether the sweep below is measuring the machine we MEANT to
                // measure. Fast mode was asked for; if the node never got there,
                // every number the sweep produces describes a different machine.
                bool sweptInLightMode = false;
                for (int i = 0; i < 120 && _tune == me; i++)
                {
                    var r = Poll(false);
                    if (StopTuneAtPool(me, r, i > 20)) return;
                    if (r.NodeUp && (r.Mode == "fast" || r.Mode == "mixed") && r.DatasetProgress >= 100) break;
                    if (i > 40 && r.NodeUp && r.Mode == "light" && r.DatasetProgress == 0)
                    {
                        sweptInLightMode = true;   // fast mode not coming
                        break;
                    }
                    Thread.Sleep(1500);
                }
                if (_tune != me) return;

                int bestN = h; double bestH = 0;
                var log = new List<string>();
                foreach (int n in candidates)
                {
                    if (!TuneStart(me, n)) return;
                    SetCalibStatus(string.Format(CultureInfo.InvariantCulture, "Auto-tuning: testing {0} cores...", n));
                    Thread.Sleep(3000);   // let the new workers spin up before sampling
                    var samples = new List<double>();
                    for (int k = 0; k < 8 && _tune == me; k++)
                    {
                        Thread.Sleep(1500);
                        var r = Poll(false);
                        if (StopTuneAtPool(me, r, k == 7 && samples.Count == 0)) return;
                        if (r.Hashrate > 0) samples.Add(r.Hashrate);
                    }
                    if (_tune != me) return;
                    double avg = TrimmedMean(samples);
                    log.Add(n + ":" + (int)avg);
                    // Candidates ascend, so a higher thread count must be
                    // MEANINGFULLY faster (>2%) to displace a lower one. On the
                    // flat top of the curve that biases toward fewer threads --
                    // same hash rate, less power and heat -- and it keeps run-to-
                    // run noise from flipping the pick between adjacent plateau
                    // counts.
                    if (avg > bestH * 1.02) { bestH = avg; bestN = n; }
                }
                if (_tune != me) return;

                Program.Note("auto-tune: " + string.Join(" ", log.ToArray()) + " -> best " + bestN + " (" + (int)bestH + " H/s)");

                // A SWEEP RUN IN THE WRONG MODE MUST NOT OVERWRITE A GOOD ONE.
                //
                // Measured on office02, 2026-09-18. It tuned properly at 15:05 --
                // "3:2185 4:2254 5:2150 ... -> best 4 (2254 H/s)". Large pages
                // then failed to allocate (physical fragmentation, which only a
                // reboot clears), so the node came up in LIGHT mode while the
                // config still said fastmode=1. The wait loop above gave up
                // after a minute, the sweep ran anyway, and at 15:41 it wrote
                // "3:190 4:210 ... 8:302 -> best 8 (302 H/s)" straight over the
                // good figures. The machine then carried an `optimal` and a
                // `hashrate` describing a crippled node, and would have kept
                // them after large pages came back.
                //
                // Light-mode numbers are not a worse measurement of the same
                // thing; they measure a different machine. So when fast mode was
                // intended, was not reached, and this machine already has a
                // recorded result that is materially better, keep the recorded
                // one. Mine at what was just measured for this session -- it is
                // the best available right now -- but do not write it down.
                // THREE WAYS A SWEEP PRODUCES NUMBERS THAT DESCRIBE NOTHING.
                //
                // Measured on JTIIJES, 2026-09-19, and this is why the guard is
                // no longer about light mode alone. The sweep read
                // "4:2 6:7 7:11 8:11 9:12 10:14 12:17 16:19 -> best 16 (19 H/s)"
                // on a machine that does 3162 H/s at 6 threads: it was not
                // really hashing, so every sample was noise near zero. The
                // candidates ascend and each only has to beat the last by 2%,
                // so a rising line of noise always elects the LARGEST thread
                // count -- the worst one on this hardware. It wrote optimal=16,
                // percent=100 and hashrate=19.8 over a good record.
                //
                // So the test is no longer "was this measured in the wrong
                // mode", it is "is this plausibly the same machine we measured
                // before". A sweep that found nothing, or that lands far below
                // a rate this PC has actually achieved, is not a worse
                // measurement of the same thing -- it is not a measurement.
                bool nothingMeasured = bestH < 1.0;
                bool farBelowRecord = _optimalThreads > 0 && _measuredHps > 0
                                      && bestH < _measuredHps * 0.75;
                bool degraded = nothingMeasured || farBelowRecord;
                if (degraded)
                {
                    Program.Note(string.Format(CultureInfo.InvariantCulture,
                        "auto-tune NOT saved: best was {0} H/s{1}, against {2} H/s already recorded; " +
                        "keeping optimal={3}. The sweep did not measure this machine as it really is.",
                        (int)bestH,
                        sweptInLightMode ? " and it ran in light mode" : "",
                        (int)_measuredHps, _optimalThreads));
                    TuneStart(me, bestN);
                    SetCalibStatus(null);
                    return;
                }

                lock (_levelGate)
                {
                    if (_tune != me) return;
                    _optimalThreads = bestN;
                    // Keep the measurement, not only the thread count it picked.
                    // This is the one place this machine's real rate is ever known.
                    if (bestH > 0) _measuredHps = bestH;
                    _percent = Cpu.PercentForThreads(bestN, _cores);
                }
                SaveConfig();
                TuneStart(me, bestN);
                SetCalibStatus(null);
                // NO MODAL HERE ANY MORE. Auto-tune used to finish by opening a
                // dialog asking pool-or-solo. It is gone: solo is the default
                // now, the Mining-mode card in the window carries both options
                // with a recommendation line, and the user can change it at any
                // moment without being asked. Interrupting somebody to put a
                // choice they already have in front of them is not a feature.
                //
                // The owner's argument, and it is the stronger one: with our own
                // pool finding ~71% of blocks, a dialog that can end with
                // "stay with the pool" is a prompt that sometimes makes the
                // concentration problem worse. A default plus a visible control
                // cannot.
            }
            catch (Exception ex)
            {
                try { Program.Note("auto-tune failed: " + ex.Message); TuneStart(me, ThreadsFor(_percent)); } catch { }
                SetCalibStatus(null);
            }
            finally { EndTune(me); }
        }

        //! Ends the sweep while the pool gives no work: every sample would be zero,
        //! and each thread count that is tried is one more login. At once when the
        //! pool said no, after a while when it only does not answer.
        //! The level stays as it was. The next pool that is chosen, or the next
        //! start, measures again.
        bool StopTuneAtPool(object me, Reading r, bool waitedLongEnough)
        {
            if (!TuneIsPointless(r, waitedLongEnough) || !EndTune(me)) return false;
            Program.Note("auto-tune stopped, nothing to measure: " + _poolUrl + " - " + PoolTalk.Reason(r.PoolStatus));
            _tuneOwed = true;
            OrderLevel();
            SetCalibStatus(null);
            return true;
        }

        internal static bool TuneIsPointless(Reading r, bool waitedLongEnough)
        {
            return r.NodeUp && r.PoolMining && !PoolTalk.Working(r.PoolStatus)
                   && (PoolTalk.Refused(r.PoolState) || waitedLongEnough);
        }

        // The pool-vs-solo MODAL used to live here (MaybeOfferSolo / AskSolo,
        // and SoloOfferForm in ModeForms.cs). Removed 2026-09-10 on the
        // owner's instruction: "there is option user will select anytime, no
        // need to offer".
        //
        // Two reasons it should not come back. Solo is the default now, so the
        // dialog could only ever reach someone already on the pool -- and its
        // "Stay with the pool" branch made the ~71% concentration problem
        // slightly worse each time it was taken. And the choice was never
        // hidden: the Mining-mode card in the window carries both options with
        // a live recommendation line, changeable at any moment. Interrupting
        // somebody to hand them a control they already have is not a feature.


        // ---------- recovery phrase ----------

        //! Offer the phrase once, from the UI thread. If the answer is no, that
        //! is remembered and never asked again; the menu item is always there.
        void OfferPhraseSetup()
        {
            if (_phrase != null || _seedDeclined || !_nodeUp) return;
            try { _sync.BeginInvoke(new Action(() => RunPhraseSetup())); }
            catch { }
        }

        void OnRecoveryPhrase()
        {
            if (_phrase != null) ShowStoredPhrase();
            else RunPhraseSetup();
        }

        //! A thin wrapper so the rest of the app can see that a modal phrase
        //! window is on screen. Nothing may stack a dialog on top of one that is
        //! showing somebody their twelve words.
        void RunPhraseSetup()
        {
            _phraseUiOpen = true;
            try { RunPhraseSetupCore(); }
            finally { _phraseUiOpen = false; }
        }

        /**
         * Create or restore a phrase-backed wallet.
         *
         * Nothing is written anywhere - not the phrase file, not the config -
         * until the node has been made to agree, address for address, with the
         * words. If any step fails the machine is left exactly as it was.
         */
        void RunPhraseSetupCore()
        {
            if (!_nodeUp)
            {
                MessageBox.Show("The PCoin node is still starting. Try again in a moment.",
                                "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            bool hasOldWallet = _phrase == null && !string.IsNullOrEmpty(_address);
            string mnemonic = null;
            bool restore;

            using (var intro = new PhraseIntroForm(hasOldWallet))
            {
                if (intro.ShowDialog() != DialogResult.OK || intro.Choice == SetupChoice.Cancel)
                {
                    _seedDeclined = true;
                    SaveConfig();
                    return;
                }

                if (intro.Choice == SetupChoice.Create)
                {
                    // A second phrase must never be generated over the top of a
                    // stored one. If the words on file are the only copy of a
                    // wallet, replacing them destroys it.
                    if (SeedStore.Exists(_dir))
                    {
                        MessageBox.Show(
                            "This PC already has a recovery phrase stored. Use \"Recovery phrase...\" to " +
                            "see it.\r\n\r\nNothing has been changed. If you really mean to start over with " +
                            "a different phrase, move " + SeedStore.PathFor(_dir) + " somewhere safe first.",
                            "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        return;
                    }
                    restore = false;
                    mnemonic = Bip39.Generate(intro.WordCount);
                    var words = mnemonic.Split(' ');
                    while (true)
                    {
                        using (var show = new PhraseShowForm(words,
                            "Write these " + words.Length + " words down, in this order",
                            "On paper, not on this computer. Anyone who has these words can spend " +
                            "your PCoin, and nobody - not even you - can recover the coins without " +
                            "them.\r\n\r\n" +
                            "There is no copy button on purpose. Keep the paper somewhere you would " +
                            "keep a passport.",
                            "I have written it down"))
                        {
                            if (show.ShowDialog() != DialogResult.OK) return;   // nothing stored
                        }
                        using (var confirm = new PhraseConfirmForm(words))
                        {
                            var r = confirm.ShowDialog();
                            if (r == DialogResult.OK) break;
                            if (r == DialogResult.Retry) continue;
                            return;                                              // nothing stored
                        }
                    }
                }
                else
                {
                    restore = true;
                    using (var rf = new PhraseRestoreForm())
                    {
                        if (rf.ShowDialog() != DialogResult.OK || string.IsNullOrEmpty(rf.Mnemonic)) return;
                        mnemonic = rf.Mnemonic;
                    }
                }
            }

            SetupOutcome outcome = null;
            string mn = mnemonic;
            var ex = BusyForm.Run(
                restore ? "Restoring your wallet and scanning the blockchain. This can take a minute."
                        : "Creating your wallet from the recovery phrase...",
                () => { outcome = _seed.Setup(mn, restore); });

            if (ex != null)
            {
                MessageBox.Show("Setup failed: " + RpcClient.Sanitize(ex.Message) +
                                "\r\n\r\nNothing has been changed.",
                                "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }
            if (outcome == null || !outcome.Ok)
            {
                MessageBox.Show((outcome == null ? "Setup did not complete." : outcome.Error) +
                                "\r\n\r\nYour existing wallet and coins have not been touched.",
                                "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            // A restore that produced a brand new wallet while a different
            // phrase is already on file would leave the stored words and the
            // wallet being paid into disagreeing with each other. Stop before
            // persisting anything: the node has an extra wallet, which is
            // harmless, and mining carries on paying where it was.
            if (SeedStore.Exists(_dir) && !outcome.AlreadySetUp)
            {
                MessageBox.Show(
                    "This PC already has a different recovery phrase stored, so the new one has not " +
                    "been saved and mining has not been redirected.\r\n\r\n" +
                    "Nothing has been lost: your existing wallets and coins are untouched. Move " +
                    SeedStore.PathFor(_dir) + " somewhere safe before restoring a different phrase.",
                    "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            // The node has now proved it derives the same address from the same
            // words. Only at this point is anything persisted.
            var info = new PhraseInfo
            {
                Wallet = outcome.Wallet,
                Address0 = outcome.Address,
                PqAddress0 = outcome.PqAddress ?? "",
                Network = outcome.Network,
                Path = outcome.Path,
                Fingerprint = outcome.Fingerprint,
                Created = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture),
                WordCount = mnemonic.Split(' ').Length
            };
            var record = new PhraseRecord
            {
                WordCount = info.WordCount,
                Network = info.Network,
                Path = info.Path,
                Wallet = info.Wallet,
                Address0 = info.Address0,
                PqAddress0 = info.PqAddress0,
                Fingerprint = info.Fingerprint,
                BirthTime = SeedWallet.GENESIS_TIME,
                BirthHeight = 0,
                Created = info.Created,
                Mnemonic = mnemonic
            };

            try
            {
                // Replacing is allowed only when the wallet already held these
                // exact keys - that is a repeat of the same setup, not a
                // different phrase overwriting an old one.
                SeedStore.Save(_dir, record, outcome.AlreadySetUp);
                PhraseInfo.Save(_dir, info);
            }
            catch (Exception saveEx)
            {
                MessageBox.Show(
                    "The wallet was created, but the phrase could not be saved on this PC:\r\n\r\n" +
                    saveEx.Message + "\r\n\r\n" +
                    "Your paper copy is what matters, so keep it safe. The \"Recovery phrase\" menu " +
                    "item will not be able to show the words again.",
                    "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }

            _phrase = info;
            _address = outcome.Address;
            _addressWallet = outcome.Wallet;
            _seedDeclined = false;
            SaveConfig();

            string confChanges = _seed.EnsureConfig();

            // Mining rewards go to the backed-up wallet from this moment. That
            // is the whole point of doing this early: the amount that is not
            // protected by the phrase stops growing today.
            if (_mining) new Thread(OrderLevel) { IsBackground = true }.Start();

            var msg = new StringBuilder();
            msg.Append("Your PCoin wallet is now backed up by your recovery phrase.\r\n\r\n");
            msg.Append("Mining rewards from now on are paid to:\r\n").Append(outcome.Address).Append("\r\n\r\n");

            // On a restore, say what the scan found. A single mistyped word that
            // happens to be another word from the list passes the checksum about
            // one time in sixteen, so a wrong phrase restores cleanly into an
            // empty wallet - and this dialog used to congratulate the user and
            // redirect mining to it with no caveat at all.
            if (restore)
            {
                if (outcome.TxCount < 0 || outcome.Balance < 0)
                    msg.Append("The node could not be asked what the scan found, so this wallet's " +
                               "balance is not known yet. Check the tray menu in a moment.\r\n\r\n");
                else if (outcome.TxCount == 0 && outcome.Balance == 0)
                    msg.Append("The scan finished and found NO transactions and a balance of zero.\r\n\r\n" +
                               "If this phrase should have coins, it is not the right phrase - check " +
                               "every word against your paper, and check whether you wrote down 12 " +
                               "words or 24. Nothing has been destroyed and your other wallets are " +
                               "untouched.\r\n\r\n");
                else
                    msg.Append("The scan found ")
                       .Append(outcome.TxCount.ToString(CultureInfo.InvariantCulture))
                       .Append(" transaction(s) and a balance of ")
                       .Append(outcome.Balance.ToString("0.########", CultureInfo.InvariantCulture))
                       .Append(" PC.\r\n\r\nIf that is not what you expected, check the words " +
                               "against your paper.\r\n\r\n");
                string pqMissing = outcome.PqMissing();
                if (pqMissing.Length > 0) msg.Append(pqMissing).Append("\r\n\r\n");
            }

            if (hasOldWallet)
                msg.Append("Your previous wallet is untouched and still holds its coins. They are not " +
                           "covered by the phrase - keep the existing wallet backup.\r\n\r\n");
            if (!string.IsNullOrEmpty(confChanges) && !confChanges.StartsWith("could not"))
                msg.Append("Added to pcoin.conf (takes effect the next time the node starts): ")
                   .Append(confChanges).Append("\r\n\r\n");
            msg.Append("You can see the words again from the tray menu.");
            MessageBox.Show(msg.ToString(), "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        /**
         * Show the stored phrase again, behind a Windows sign-in prompt.
         *
         * The phrase file is encrypted for this Windows account, so this prompt
         * is not what keeps an attacker out - it is what keeps a passer-by at an
         * unattended desk out, and what makes revealing the words a deliberate
         * act rather than an accident.
         */
        void ShowStoredPhrase()
        {
            var outcome = WindowsUnlock.Prompt(null,
                "Confirm your Windows sign-in to show your PCoin recovery phrase.");

            if (outcome == WindowsUnlock.Outcome.Cancelled) return;
            if (outcome == WindowsUnlock.Outcome.WrongCredential)
            {
                MessageBox.Show("That did not match your Windows sign-in. Nothing has been shown.",
                                "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (outcome == WindowsUnlock.Outcome.CannotVerify)
            {
                // Never lock somebody out of their own recovery phrase because
                // of how they sign in to Windows. Say plainly what this does and
                // does not protect, and make them type something.
                using (var t = new TypeToConfirmForm(
                    "Windows could not check who you are",
                    "This PC signs in with a PIN, a fingerprint or no password, so there is nothing " +
                    "here that can be verified.\r\n\r\n" +
                    "Your recovery phrase is stored encrypted for this Windows account, so anyone " +
                    "already signed in as you could read it. Showing it now only makes sense if you " +
                    "are alone and no screen sharing or recording is running.",
                    "SHOW"))
                {
                    if (t.ShowDialog() != DialogResult.OK) return;
                }
            }

            PhraseRecord rec;
            try { rec = SeedStore.Load(_dir); }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "The stored recovery phrase could not be decrypted on this PC.\r\n\r\n" + ex.Message +
                    "\r\n\r\nThis happens when the phrase was saved by a different Windows account, or " +
                    "when the file was copied here from another machine. Your paper copy still works; " +
                    "the wallet itself is unaffected.",
                    "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (rec == null || string.IsNullOrEmpty(rec.Mnemonic))
            {
                MessageBox.Show("There is no recovery phrase stored on this PC.",
                                "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            // Only once the node reports pqv2 as active: before that anyone can
            // take coins sent to a pc1z address, and an address on screen is an
            // address somebody pays.
            string pqLine = _pqV2Active && !string.IsNullOrEmpty(rec.PqAddress0)
                ? "First PQ v2 address: " + rec.PqAddress0 + "\r\n"
                : "";
            using (var show = new PhraseShowForm(rec.Mnemonic.Split(' '),
                "Your PCoin recovery phrase",
                "These " + rec.WordCount + " words rebuild this wallet on any machine. " +
                "Check them against your paper.\r\n\r\n" +
                "First address: " + rec.Address0 + "\r\n" +
                pqLine +
                "Derivation: " + rec.Path + " (BIP84) & m/860h + m/861h (PQ v2)",
                "Close"))
            {
                show.ShowDialog();
            }
        }

        void UpdatePqMenu()
        {
            if (_miMigratePq == null) return;
            if (_phrase == null)
            {
                _miMigratePq.Visible = false;
                return;
            }
            _miMigratePq.Visible = true;
            if (!_nodeUp)
            {
                _miMigratePq.Text = "Quantum-Resistant (pc1z): waiting for node";
                _miMigratePq.Enabled = false;
            }
            else if (!_pqV2Active)
            {
                _miMigratePq.Text = _hasPqDescriptors
                    ? "Quantum-Resistant (pc1z): ready (pre-activation)"
                    : "Quantum-Resistant (pc1z): pre-activation";
                _miMigratePq.Enabled = false;
            }
            else
            {
                _miMigratePq.Text = "Move to Quantum-Resistant (pc1z)...";
                _miMigratePq.Enabled = true;
            }
        }

        void OnMigratePq()
        {
            if (_phrase == null || !_nodeUp) return;
            bool pqActive = false, hasPq = false, readBalances = false;
            long legacySat = 0, pqSat = 0;
            var checkEx = BusyForm.Run("Checking quantum-resistant (PQ v2) status...", () =>
            {
                pqActive = _seed.IsPqV2Active();
                if (!pqActive) return;
                hasPq = _seed.HasPqDescriptors(_phrase.Wallet);
                if (hasPq) readBalances = _seed.GetLegacyVsPqBalances(_phrase.Wallet, out legacySat, out pqSat);
            });
            if (checkEx != null)
            {
                MessageBox.Show("Could not check quantum-resistant status: " + RpcClient.Sanitize(checkEx.Message),
                                "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (!pqActive)
            {
                MessageBox.Show("Quantum-resistant (pc1z) addresses are not active on the network yet.",
                                "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            if (!hasPq)
            {
                if (!SeedStore.Exists(_dir))
                {
                    MessageBox.Show("This wallet does not have PQ v2 descriptors installed and no stored phrase was found.",
                                    "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                PhraseRecord rec;
                try { rec = SeedStore.Load(_dir); }
                catch (Exception ex)
                {
                    MessageBox.Show("Could not read the stored recovery phrase: " + ex.Message,
                                    "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                if (rec == null || string.IsNullOrEmpty(rec.Mnemonic)) return;
                SetupOutcome upg = null;
                var upgEx = BusyForm.Run("Installing quantum-resistant (pc1z) keys...", () =>
                {
                    upg = _seed.EnsurePqDescriptors(rec.Mnemonic, false);
                    if (upg != null && upg.Ok && upg.PqReady)
                    {
                        hasPq = true;
                        readBalances = _seed.GetLegacyVsPqBalances(_phrase.Wallet, out legacySat, out pqSat);
                    }
                });
                if (upgEx != null || upg == null || !upg.Ok || !upg.PqReady)
                {
                    MessageBox.Show("Could not install PQ v2 descriptors: " +
                                    (upgEx != null ? RpcClient.Sanitize(upgEx.Message) : (upg != null ? (upg.Error ?? upg.PqNote) : "unknown error")),
                                    "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    return;
                }
                if (!string.IsNullOrEmpty(upg.PqAddress))
                {
                    _phrase.PqAddress0 = upg.PqAddress;
                    try { PhraseInfo.Save(_dir, _phrase); } catch { }
                }
            }
            if (!readBalances)
            {
                MessageBox.Show("Could not read confirmed spendable coins from the wallet.",
                                "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (legacySat <= 0L)
            {
                MessageBox.Show(pqSat > 0L
                    ? "All confirmed spendable coins are already on quantum-resistant (pc1z) addresses."
                    : "There are no confirmed spendable legacy coins to move yet.",
                    "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            if (legacySat + pqSat < SlhDsa.DUST_SAT)
            {
                MessageBox.Show("Confirmed spendable balance is below the quantum-resistant dust floor (0.00006252 PCN).",
                                "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            var ans = MessageBox.Show(
                "Move all confirmed spendable coins (" + Amounts.ToPlainString(legacySat + pqSat) + " PCN) " +
                "to a fresh quantum-resistant (pc1z) address belonging to your existing recovery phrase?\r\n\r\n" +
                "The network fee (1 sat/vB) will be subtracted from the moved amount.",
                "Move to Quantum-Resistant (pc1z)",
                MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (ans != DialogResult.Yes) return;

            bool ok = false;
            string dest = null, txid = null, err = null;
            var migEx = BusyForm.Run("Moving coins to a quantum-resistant (pc1z) address...", () =>
            {
                ok = _seed.MigrateToPqV2(_phrase.Wallet, out dest, out txid, out err);
            });
            if (migEx != null || !ok)
            {
                MessageBox.Show("Migration failed: " + (migEx != null ? RpcClient.Sanitize(migEx.Message) : (err ?? "unknown error")),
                                "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }
            MessageBox.Show("Coins moved to quantum-resistant address:\r\n" + dest + "\r\n\r\nTransaction ID:\r\n" + txid,
                            "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        // ---------- forwarding ----------

        /**
         * Open the forwarding settings.
         *
         * Modal, and deliberately so: the address it writes is the destination
         * of every future block reward, and the engine re-reads that value at
         * the commit point of a send. One window at a time is one decision at a
         * time.
         */
        void OpenForwardSettings()
        {
            try
            {
                using (var f = new ForwardSettingsForm(_forward, _rpc,
                           () => string.IsNullOrEmpty(_addressWallet) ? WALLET_MAIN : _addressWallet))
                {
                    f.ShowDialog();
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show("The forwarding settings could not be opened.\r\n\r\n" + ex.Message,
                                "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            UpdateForwardMenu();
            PushToWindow(_nodeUp);
        }

        void OnAckProbe()
        {
            try { _forward.AcknowledgeProbe(); }
            catch (Exception ex)
            {
                MessageBox.Show("That could not be saved.\r\n\r\n" + ex.Message,
                                "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        /** Called by the engine from its worker thread. Hops to the UI thread. */
        void OnForwardChanged()
        {
            try
            {
                _sync.BeginInvoke(new Action(() =>
                {
                    UpdateForwardMenu();
                    PushToWindow(_nodeUp);
                }));
            }
            catch { }
        }

        /**
         * The three notifications forwarding is allowed to raise, and no others.
         * (The one about a pool that refuses this PC is NotePoolRefusal.)
         *
         * Settled, the test payment arriving, and being stuck after three
         * consecutive failures. "No peers", "syncing" and "nothing mature yet"
         * NEVER notify - they are ordinary states shown in the app. That
         * restraint is a design decision, not a limitation.
         */
        void Balloon(string title, string body, bool important)
        {
            try
            {
                _sync.BeginInvoke(new Action(() =>
                {
                    try
                    {
                        _icon.BalloonTipTitle = title;
                        _icon.BalloonTipText = body;
                        _icon.BalloonTipIcon = important ? ToolTipIcon.Warning : ToolTipIcon.Info;
                        _icon.ShowBalloonTip(important ? 20000 : 10000);
                    }
                    catch { }
                }));
            }
            catch { }
        }

        /**
         * Forwarding's three menu lines.
         *
         * The destination is shown in EVERY non-holding state, straight from
         * persisted intent - never only inside a status sentence, and never from
         * a live reading that can go away when the node does.
         */
        void UpdateForwardMenu()
        {
            ForwardStatus f;
            try { f = _forward.Status; }
            catch { return; }

            bool holding = f.State == ForwardState.HOLDING || string.IsNullOrEmpty(f.Address);
            string line;
            if (f.HasSweep && f.SweepState != SweepState.SETTLED)
            {
                line = "Forwarding " + ForwardPolicy.CoinsSat(f.SweepAmountSat) + " - " +
                       ForwardPolicy.SweepWording(f.SweepState, f.SweepConfirmations);
            }
            else if (holding)
            {
                line = "Not forwarding - coins stay in this wallet";
            }
            else if (f.State == ForwardState.PROBING_PENDING)
            {
                line = "Forwarding: a test payment is due once coins mature";
            }
            else if (f.State == ForwardState.PROBING_SENT)
            {
                line = f.ProbeConfirmed
                    ? "Test payment arrived - forwarding starts now"
                    : "Test payment sent - waiting for it to confirm";
            }
            else
            {
                line = "Forwarding is on";
                if (f.EtaMs > 0) line += " - next in about " + ForwardPolicy.RoughDuration(f.EtaMs);
            }
            if (!holding && !string.IsNullOrEmpty(f.Blocked) && !f.HasSweep)
                line += "  (not forwarding: " + f.Blocked + ")";
            if (!string.IsNullOrEmpty(f.Error)) line += "  !";
            _miForward.Text = line;
            _miForward.Visible = true;

            _miForwardTo.Text = holding ? "" : "Forwarding to: " + f.Address;
            _miForwardTo.Visible = !holding;

            _miForwardLast.Visible = !string.IsNullOrEmpty(f.LastTxid);
            if (_miForwardLast.Visible)
            {
                _miForwardLast.Text = "Last forward: " + ForwardPolicy.CoinsSat(f.LastAmountSat) +
                                      " on " + new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)
                                          .AddMilliseconds(f.LastAtMs).ToLocalTime()
                                          .ToString("d MMM yyyy HH:mm", CultureInfo.InvariantCulture) +
                                      "  -  " + f.LastTxid;
            }

        }

        /**
         * The forwarding status the window should draw.
         *
         * When the node is gone, the user's intent and the address they chose
         * are properties of the install and stay on screen; whether a sweep is
         * in flight, how many confirmations it has and what is blocking it are
         * live readings and go back to unknown, rather than sitting there as
         * though they were still being updated.
         */
        ForwardStatus ForwardForDisplay(bool nodeUp)
        {
            try
            {
                var f = _forward.Status;
                if (nodeUp) return f;
                return new ForwardStatus
                {
                    State = f.State,
                    Address = f.Address,
                    ProbeConfirmed = f.ProbeConfirmed,
                    ProbeAcked = f.ProbeAcked,
                    HasRecord = f.HasRecord,
                    Error = f.Error,
                    LastTxid = f.LastTxid,
                    LastAmountSat = f.LastAmountSat,
                    LastAtMs = f.LastAtMs,
                    LastAddress = f.LastAddress,
                };
            }
            catch { return new ForwardStatus(); }
        }

        //! What the forwarding engine needs from the tray's own poll.
        NodeStats ForwardStatsFrom(Reading r)
        {
            return new NodeStats
            {
                Height = r.Height,
                Headers = r.Headers,
                InitialBlockDownload = r.InitialBlockDownload,
                TipTimeSec = r.TipTimeSec,
            };
        }

        // ---------- status ----------

        /**
         * The timer tick. Decides how much to ask the node for, and how often.
         *
         * This app runs for months on somebody else's PC, so the cost of simply
         * being open matters. Three rules keep it near zero:
         *
         *  - with the window closed there is nothing to animate, so it polls
         *    every three seconds, as it always did;
         *  - with the window open it polls once a second, but only for the hash
         *    rate, which is a single small call over loopback;
         *  - chain height, peers and difficulty change slowly and cost more, so
         *    they are refreshed every five seconds either way.
         */
        void Refresh()
        {
            _tick++;
            bool windowOpen = _window != null && _window.IsVisible;
            if (!windowOpen && (_tick % 3) != 0) return;

            if (_pollBusy) return;
            _pollBusy = true;
            bool full = (_tick % 5) == 0 || !_haveChainInfo;
            var t = new Thread(() =>
            {
                Reading r = null;
                try { r = Poll(full); }
                catch { }
                try
                {
                    var got = r;
                    _sync.BeginInvoke(new Action(() =>
                    {
                        try { ApplyReading(got); }
                        finally { _pollBusy = false; }
                    }));
                }
                catch { _pollBusy = false; }
            })
            { IsBackground = true };
            t.Start();
        }

        //! What one poll of the node returns. Null fields mean "not answered".
        internal class Reading
        {
            public bool Full;               // chain fields were refreshed too
            //! getblockchaininfo ANSWERED. Distinct from Full, which only says a
            //! full poll was attempted. The fallback below fills Height from
            //! getblockcount and sets Headers = Height, which makes `Syncing`
            //! compute to false out of nothing -- so without this flag an
            //! unreadable chain is indistinguishable from a caught-up one.
            public bool ChainRead;
            public bool NodeUp;
            public string Problem;          // why not, in words, when NodeUp is false
            public bool Hashing;
            public int Threads;
            public double Hashrate;
            public string Mode;             // "fast" / "light" / "mixed"
            public int DatasetProgress;     // RandomX fast-mode dataset build %, 0-100
            public long BlocksFound;
            public int Cores;
            //! Pool mining. PoolMining false means the three below are
            //! meaningless, NOT zero -- a solo miner must never be rendered as
            //! "0 shares accepted", which reads as broken.
            public bool PoolMining;
            public long SharesAccepted;
            public long SharesRejected;
            public string PoolState;
            public string PoolStatus;
            public long Height;
            public long Headers;
            public double Progress = 1.0;
            public bool Syncing;
            public double Difficulty;
            public double NetworkHashps;    // whole-network H/s, for the pool-vs-solo advice
            public int Peers = -1;
            public string Version;

            // Forwarding needs the RAW readings, not the display-friendly ones.
            // Its sync tolerance is 3 blocks where the display uses 2, and it
            // needs the initialblockdownload flag itself rather than the folded
            // Syncing above; a tip age check needs the tip's own timestamp.
            public bool InitialBlockDownload;
            public long TipTimeSec;
            public HashSet<string> LoadedWallets;
            public bool PqV2Active;
            public bool HasPqDescriptors;
        }

        /**
         * Read the node's state. Runs on a worker thread; touches no UI.
         *
         * Prefers the loopback HTTP RPC, which costs one socket, and falls back
         * to bitcoin-cli if that fails for any reason. The fallback is what
         * keeps "is the node up?" as reliable as it was before this window
         * existed - that answer drives whether mining is restarted, so it must
         * never become less trustworthy than the process-spawning version.
         */
        /**
         * Say, in one sentence a non-technical person can act on, why the node
         * is not answering.
         *
         * "Node not running" was the only thing this app ever said, whatever
         * the cause: a blocked port, a missing binary, a wrong data directory
         * and a crashed process all looked identical. Somebody whose firewall
         * is eating loopback RPC has no way to guess that from those three
         * words, so each cause now names itself and says what to do about it.
         */
        string DiagnoseNode()
        {
            string exe = NodeExe();
            if (!File.Exists(exe))
                return "bitcoind.exe was not found in " + _dir + " or in "
                     + Path.Combine(_dir, "bin") + ". If you unzipped the release, "
                     + "run install.ps1 from pc.am instead - it puts the files where "
                     + "they belong.";

            // OUR node, not any bitcoind. This whole function exists because
            // "a blocked port, a missing binary, a wrong data directory and a
            // crashed process all looked identical" -- and asking about every
            // bitcoind on the machine put it straight back there: on a PC that
            // also runs PCoinWallet this was ALWAYS true, so the diagnosis
            // confidently named the wrong cause. A wrong diagnosis is worse
            // than none; it sends the reader somewhere else entirely.
            bool processAlive = NodeOwnsOurDatadir();

            string datadir = string.IsNullOrEmpty(_datadir) ? RpcClient.DefaultDataDir() : _datadir;
            if (!Directory.Exists(datadir))
                return "The data folder " + datadir + " does not exist.";

            if (!processAlive)
            {
                return _startedNode || _nodeEverUp
                    ? "The PCoin node stopped. Restarting it..."
                    : "Starting the PCoin node...";
            }

            // The process is alive but not answering. Distinguish "still
            // starting" from "something is in the way", because the advice is
            // completely different.
            if (!File.Exists(Path.Combine(datadir, ".cookie")))
                return "The node is starting up (no RPC cookie in " + datadir + " yet).";

            var probe = _rpc.Call("uptime", "[]");
            string err = probe.Error ?? "";

            // A node that is loading is not a broken node. Core answers RPC
            // during startup with error -28 and a human-readable stage, and it
            // can sit there for a while: after an unclean shutdown the wallet
            // is rescanned from its last flushed block, which on a fresh reboot
            // means replaying the chain. Reporting that as "not running" is
            // what makes people think mining has failed when it is seconds
            // away from starting - so show the node's own progress instead.
            if (err.IndexOf("-28", StringComparison.Ordinal) >= 0 ||
                err.IndexOf("warmup", StringComparison.OrdinalIgnoreCase) >= 0 ||
                err.IndexOf("Loading", StringComparison.OrdinalIgnoreCase) >= 0 ||
                err.IndexOf("Rescanning", StringComparison.OrdinalIgnoreCase) >= 0 ||
                err.IndexOf("Verifying", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                string stage = err;
                int q = stage.LastIndexOf(':');
                if (q >= 0 && q + 1 < stage.Length) stage = stage.Substring(q + 1).Trim();
                return "The node is starting up: " + (stage.Length > 0 ? stage : "please wait")
                     + ". Mining begins on its own when it is ready.";
            }

            if (err.IndexOf("401", StringComparison.Ordinal) >= 0 ||
                err.IndexOf("Unauthorized", StringComparison.OrdinalIgnoreCase) >= 0)
                return "The node refused this app's credentials. Delete .cookie in " + datadir
                     + " and restart the node.";
            if (err.IndexOf("actively refused", StringComparison.OrdinalIgnoreCase) >= 0 ||
                err.IndexOf("refused", StringComparison.OrdinalIgnoreCase) >= 0)
                return "Nothing is listening on 127.0.0.1:" + _rpc.Port + ". The node is still "
                     + "starting, or a firewall or security tool is blocking local connections "
                     + "to that port - allow bitcoind.exe on loopback.";
            if (err.IndexOf("timed out", StringComparison.OrdinalIgnoreCase) >= 0 ||
                err.IndexOf("timeout", StringComparison.OrdinalIgnoreCase) >= 0)
                return "The node is not answering in time. It may be busy starting up, or a "
                     + "firewall is silently dropping connections to 127.0.0.1:" + _rpc.Port + ".";
            if (err.Length > 0) return "The node is not answering: " + err;
            return "The node is running but not answering yet.";
        }

        Reading Poll(bool full)
        {
            var r = new Reading { Full = full };
            object mi = null;
            var http = _rpc.Call("getcpuminerinfo", "[]");
            if (http.Ok) mi = http.Result;
            if (mi == null)
            {
                string info = Cli("getcpuminerinfo");
                if (info == null)
                {
                    // Both routes failed, so work out what to tell the user.
                    // Done here, on the polling thread, because it touches the
                    // filesystem and makes another RPC attempt.
                    try { r.Problem = DiagnoseNode(); }
                    catch (Exception ex) { r.Problem = "The node is not answering: " + ex.Message; }
                    return r;                                // NodeUp stays false
                }
                try { mi = Json.Parse(info); } catch { }
            }
            r.NodeUp = true;
            ReadMiner(mi, r);

            if (!full) return r;

            var bc = _rpc.Call("getblockchaininfo", "[]");
            if (bc.Ok && bc.Result != null)
            {
                r.Height = (long)(Json.Number(bc.Result, "blocks") ?? 0);
                r.Headers = (long)(Json.Number(bc.Result, "headers") ?? 0);
                r.Progress = Json.Number(bc.Result, "verificationprogress") ?? 1.0;
                r.Difficulty = Json.Number(bc.Result, "difficulty") ?? 0;
                bool? ibd = Json.Bool(bc.Result, "initialblockdownload");
                r.InitialBlockDownload = ibd.HasValue && ibd.Value;
                // The tip's OWN timestamp, not mediantime, which lags five
                // blocks - well over an hour at this chain's spacing - and would
                // make the forwarding tip-age check meaningless.
                r.TipTimeSec = (long)(Json.Number(bc.Result, "time") ?? 0);
                // Two blocks of slack: a node one block behind the headers it
                // has seen is not "syncing", it is simply between blocks.
                r.Syncing = r.InitialBlockDownload || r.Headers - r.Height > 2;
                r.ChainRead = true;
            }
            else
            {
                string chain = Cli("getblockcount");
                if (chain != null) long.TryParse(chain.Trim(), out r.Height);
                r.Headers = r.Height;
            }

            var pc = _rpc.Call("getconnectioncount", "[]");
            if (pc.Ok && pc.Result is double) r.Peers = (int)(double)pc.Result;

            // Whole-network hash rate, for the pool-vs-solo advice. A failed call
            // leaves it 0, which AdviseMode renders as "measuring" -- never a
            // confident wrong recommendation from an unreadable network figure.
            var gm = _rpc.Call("getmininginfo", "[]");
            if (gm.Ok && gm.Result != null) r.NetworkHashps = Json.Number(gm.Result, "networkhashps") ?? 0;

            // Which wallets are open. Forwarding treats "the payout wallet is in
            // this set" as a precondition and, during reconciliation, THROWS
            // when it is not - a wallet that cannot be asked is not evidence
            // that nothing is in flight. A failed listwallets leaves this null,
            // which is unknown, not empty.
            var lw = _rpc.Call("listwallets", "[]");
            if (lw.Ok)
            {
                var names = Json.Arr(lw.Result);
                if (names != null)
                {
                    var set = new HashSet<string>(StringComparer.Ordinal);
                    foreach (var n in names) { var s = n as string; if (s != null) set.Add(s); }
                    r.LoadedWallets = set;
                }
            }

            r.PqV2Active = _seed.IsPqV2Active();
            if (_phrase != null && !string.IsNullOrEmpty(_phrase.Wallet))
                r.HasPqDescriptors = _seed.HasPqDescriptors(_phrase.Wallet);

            // The version never changes under a running node, so read it rarely.
            if (--_versionTick <= 0 || string.IsNullOrEmpty(_nodeVersion))
            {
                _versionTick = 200;
                var ni = _rpc.Call("getnetworkinfo", "[]");
                if (ni.Ok && ni.Result != null)
                {
                    string sub = Json.Str(ni.Result, "subversion");
                    if (!string.IsNullOrEmpty(sub)) r.Version = sub.Trim('/').Replace(":", " ");
                }
            }
            return r;
        }

        //! What getcpuminerinfo says.
        internal static void ReadMiner(object mi, Reading r)
        {
            bool? m = Json.Bool(mi, "mining");
            r.Hashing = m.HasValue && m.Value;
            r.Threads = (int)(Json.Number(mi, "threads") ?? 0);
            r.Hashrate = Json.Number(mi, "hashespersec") ?? 0;
            r.Mode = Json.Str(mi, "mode");
            r.DatasetProgress = (int)(Json.Number(mi, "datasetprogress") ?? 0);
            r.BlocksFound = (long)(Json.Number(mi, "blocksfound") ?? 0);
            r.Cores = (int)(Json.Number(mi, "cores") ?? 0);
            bool? p = Json.Bool(mi, "pool");
            r.PoolMining = p.HasValue && p.Value;
            if (r.PoolMining)
            {
                r.SharesAccepted = (long)(Json.Number(mi, "sharesaccepted") ?? 0);
                r.SharesRejected = (long)(Json.Number(mi, "sharesrejected") ?? 0);
                r.PoolState = Json.Str(mi, "poolstate");
                r.PoolStatus = Json.Str(mi, "poolstatus");
            }
        }

        /** Fold a reading into the display. UI thread only. */
        void ApplyReading(Reading r)
        {
            if (r == null || !r.NodeUp)
            {
                _nodeUp = false;
                _hashing = false;
                _history.Add(0.0);
                _problem = (r == null || string.IsNullOrEmpty(r.Problem))
                    ? "The PCoin node is not answering."
                    : r.Problem;
                _icon.Icon = _iconIdle;
                _icon.Text = Truncate("PCoin Miner - " + _problem);
                _miStatus.Text = _problem;
                _miChain.Text = "";
                _miEarned.Text = "";
                // Nothing that follows a lost node may be trusted until it has
                // been re-checked, so reconciliation has to run again before any
                // build is permitted.
                try { _forward.OnNodeLost(); } catch { }
                UpdateForwardMenu();
                PushToWindow(false);
                ReviveNode();
                return;
            }
            _nodeUp = true;
            _nodeEverUp = true;
            _problem = null;
            // An adopted node can be in the wrong mode for the whole session.
            MaybeRestartAdoptedLightNode(r);
            bool mining = r.Hashing;
            _hashing = r.Hashing && r.Threads > 0;
            _threads = r.Threads;
            _hashrate = r.Hashrate;
            _blocksFound = r.BlocksFound;
            _poolMining = r.PoolMining;
            // Stamp the heartbeat on a rise; clear it on a reset (a pool switch
            // sends the count back to 0, which is not a new share) and when solo.
            if (r.PoolMining)
            {
                if (r.SharesAccepted > _sharesAccepted) _lastShareMs = _shareClock.ElapsedMilliseconds;
                else if (r.SharesAccepted < _sharesAccepted) _lastShareMs = -1;
            }
            else _lastShareMs = -1;
            _sharesAccepted = r.SharesAccepted;
            _sharesRejected = r.SharesRejected;
            _poolState = r.PoolState ?? "";
            _poolStatus = r.PoolStatus ?? "";
            NotePoolRefusal();
            if (r.Cores > 0 && r.Cores != _cores)
            {
                // The level is per cent; a number somebody picked must not change with this.
                _cores = r.Cores;
                if (_chosenCores > 0) _percent = Cpu.PercentForThreads(_chosenCores, _cores);
            }
            // Chain fields are only present on a full poll; on a rate-only tick
            // the previous values stand rather than being zeroed.
            if (r.Full)
            {
                // Same distinction: a full poll whose getblockchaininfo failed
                // has not given us chain info, and SoloBlockedBySync() reads
                // _haveChainInfo as "we know where the chain is".
                if (r.ChainRead) _haveChainInfo = true;
                if (r.Height > 0) _height = r.Height;
                _headers = r.Headers;
                _progress = r.Progress;
                _syncing = r.Syncing;
                // Watch the tip with OUR clock. A node that wedges freezes
                // headers and blocks together, so nothing below this line can
                // tell it apart from a caught-up node - see MaybeRecoverStaleTip.
                NoteTipHeight(r.Height);
                // Count up on agreement, reset to zero on a single disagreement.
                //
                // ONLY A POLL THAT ACTUALLY READ THE CHAIN MAY MOVE THIS.
                // When getblockchaininfo fails the fallback above sets
                // Headers = Height from getblockcount -- and 0 - 0 > 2 is false,
                // as is InitialBlockDownload -- so `Syncing` comes out false on
                // a node that answered nothing. Three such polls used to satisfy
                // the gate and release solo mining, which is the one thing this
                // gate exists to stop: a fresh solo install once mined three
                // blocks onto its own fork from height 16. An unreadable chain
                // resolves nothing (doc/ENGINEERING-INVARIANTS.md) -- it neither advances the
                // count nor clears it, so the run must simply be re-earned.
                if (r.ChainRead)
                {
                    if (r.Syncing) _syncOkPolls = 0;
                    else if (_syncOkPolls < SYNC_OK_POLLS_REQUIRED) _syncOkPolls++;
                }
                _difficulty = r.Difficulty;
                _networkHps = r.NetworkHashps;
                _peers = r.Peers;
                if (!string.IsNullOrEmpty(r.Version)) _nodeVersion = r.Version;
            }

            // Record the rate whether or not the window is open, so opening it
            // shows the hour that just passed instead of an empty graph.
            _history.Add(_hashing ? _hashrate : 0.0);

            // A wedged node looks exactly like a caught-up one from every field
            // above, so this is checked on its own schedule. Cheap: it returns
            // immediately unless the tip has sat still for twenty minutes, and
            // it is a no-op for pool miners.
            MaybeRecoverStaleTip();

            // NOTE: _mining is the user's saved INTENT and must not be
            // overwritten from the node's observed state. An earlier version
            // assigned it here, so restarting the node — an upgrade, a crash —
            // left the app reading "not mining" while the node was still
            // starting, then persisted that to the config. Mining silently
            // stayed off afterwards; this was observed on all three machines
            // after a binary upgrade. The observed value drives the display
            // only; intent changes solely through SetMode().
            if (Tuning)
            {
                // Calibration owns the miner: it restarts workers between
                // candidates, and in those brief gaps `mining` reads false. The
                // recovery branch below must NOT fire here or it would start
                // mining at the saved percent and fight the benchmark.
                _icon.Icon = _iconMining;
                _miStatus.Text = _calibStatus ?? "Auto-tuning threads...";
                _icon.Text = Truncate("PCoin Miner - auto-tuning");
            }
            else if (mining && _threads > 0)
            {
                // THE GUARD IN StartMining IS NOT ENOUGH ON ITS OWN: it only
                // decides whether to BEGIN. A node that falls behind afterwards
                // -- a long stall, a reorg, a restart into a stale tip -- would
                // keep a solo miner building on it. Re-check every tick and stop
                // rather than carry on; the branch above restarts it when the
                // chain is current again.
                if (string.IsNullOrEmpty(_poolUrl) && SoloBlockedBySync())
                {
                    Program.Note("solo mining stopped: the node is no longer current");
                    var st = new Thread(() => Cli("stopmining")) { IsBackground = true };
                    st.Start();
                }
                if (_poolMining && !PoolTalk.Working(_poolStatus))
                {
                    // The threads are there and the pool gives them nothing to do.
                    _icon.Icon = _iconIdle;
                    _miStatus.Text = "Not mining: " + PoolTalk.Reason(_poolStatus);
                    _icon.Text = Truncate("PCoin Miner - " + PoolTalk.Headline(_poolState));
                }
                else
                {
                    _icon.Icon = _iconMining;
                    _miStatus.Text = string.Format(CultureInfo.InvariantCulture,
                        "{0} at {1}% - {2} of {3} cores - {4:0.0} H/s",
                        _poolMining ? "Pool mining" : "Mining",
                        _percent, _threads, _cores, _hashrate);
                    _icon.Text = Truncate(string.Format(CultureInfo.InvariantCulture,
                        "PCoin {0} - {1}%, {2:0.0} H/s",
                        _poolMining ? "Pool Miner" : "Miner", _percent, _hashrate));
                }
            }
            else if (_mining)
            {
                // Intent is on but the node is not hashing: it is still coming
                // up, or the miner was stopped underneath us. Say so, and get
                // it going again rather than quietly giving up.
                _icon.Icon = _iconIdle;
                _miStatus.Text = Tuning ? "Auto-tuning..." : "Starting miner...";
                _icon.Text = Tuning ? "PCoin Miner - auto-tuning" : "PCoin Miner - starting";
                if (_nodeUp && !string.IsNullOrEmpty(_address))
                {
                    // The deferred tune, once solo is actually possible. Checked
                    // here because Calibrate only ever runs at start, so without
                    // this a machine that booted mid-sync is never tuned.
                    if (_calibDeferred && !Tuning && !SoloBlockedBySync())
                    {
                        _calibDeferred = false;
                        Program.Note("auto-tune resuming: the chain is current");
                        BeginCalibrationOrMine();
                    }
                    /*
                     * THIS RAN ONCE A SECOND, AND THAT IS A LIVELOCK, NOT A RETRY.
                     *
                     * The tick is 1 s. Any second in which the node is not hashing
                     * ended here, and this spawned ANOTHER thread issuing
                     * startmining/startpoolmining -- which stops every worker and,
                     * in fast mode, throws away the 2 GiB dataset and starts
                     * building it again. A build takes longer than a second, so
                     * the node was never hashing when the next tick arrived, so it
                     * was restarted again. It can never finish. The window sits on
                     * "Starting the miner" and "- - H/s" for ever, on a node that
                     * is perfectly healthy and a chain that is fully synced.
                     *
                     * It also destroyed the auto-tune, which is how it was found.
                     * Calibrate() restarts the miner at each candidate thread
                     * count and samples the rate; between candidates the node
                     * correctly reports "not hashing", so this branch fired and
                     * restarted mining at _percent threads UNDER the measurement.
                     * Every sample then reads near zero and, because candidates
                     * ascend and each need only beat the last by 2%, a rising line
                     * of noise always elects the largest thread count -- the worst
                     * one. That is the JTIIJES sweep v1.4.34 went looking for:
                     * "4:2 6:7 7:11 8:11 9:12 10:14 12:17 16:19 -> best 16".
                     * v1.4.34 stopped such a sweep being SAVED, which was right and
                     * did not touch the cause.
                     *
                     * Reported from the field on 2026-09-20 with two screenshots: a
                     * healthy node at height 8,747, "Stop mining" showing, no hash
                     * rate, and "I have to run the command manually via the command
                     * line before the app displays the hash rate" -- which works
                     * precisely because once the node IS hashing this branch stops
                     * firing and the hammering stops.
                     *
                     * So: never while the sweep is running, never two at once, and
                     * not more than once every START_RETRY_SECONDS. A restart that
                     * needs longer than 15 s to take hold is now allowed to.
                     */
                    else if (!Tuning && !_startInFlight
                             && (DateTime.UtcNow - _lastStartAttempt).TotalSeconds >= START_RETRY_SECONDS)
                    {
                        _lastStartAttempt = DateTime.UtcNow;
                        _startInFlight = true;
                        var t = new Thread(() =>
                        {
                            try { lock (_orderGate) { if (_mining && !Tuning) OrderLevel(); } }
                            finally { _startInFlight = false; }
                        })
                        { IsBackground = true };
                        t.Start();
                    }
                }
                else if (_nodeUp && string.IsNullOrEmpty(_address) && !_noAddressLogged)
                {
                    // Silence here was its own bug: with no payout address there
                    // is nothing to start, and the window said "Starting the
                    // miner" indefinitely without ever saying why.
                    _noAddressLogged = true;
                    Program.Note("mining is switched on but no payout address is set, so nothing can be started");
                }
            }
            else
            {
                _icon.Icon = _iconIdle;
                _miStatus.Text = "Not mining";
                _icon.Text = "PCoin Miner - not mining";
            }
            _miChain.Text = "Blockchain height: " + _height.ToString(CultureInfo.InvariantCulture);
            // A POOL MINER FINDS NO BLOCKS, BY DESIGN -- the pool submits them.
            // `blocksfound` therefore stays 0 forever here, and showing that
            // line unchanged would tell someone earning steadily that they have
            // earned nothing. Show the thing that is actually accumulating.
            if (_poolMining)
            {
                _miEarned.Text = "Shares accepted by the pool: "
                    + _sharesAccepted.ToString(CultureInfo.InvariantCulture)
                    + (_sharesRejected > 0
                        ? " (" + _sharesRejected.ToString(CultureInfo.InvariantCulture) + " rejected)"
                        : "");
            }
            else
            {
                _miEarned.Text = "Blocks mined by this PC: " + _blocksFound.ToString(CultureInfo.InvariantCulture);
            }
            _miPhrase.Text = _phrase == null ? "Set up a recovery phrase..." : "Recovery phrase...";
            UpdateBalances();

            // The forwarding tick, on a FULL poll only - the rate-only ticks
            // carry no chain fields at all, and a decision made on a zeroed
            // height is a decision made on a number nobody read.
            //
            // This only DECIDES whether to evaluate. The work itself runs on the
            // engine's own background thread: sendall alone can take a minute
            // and this is the UI thread that drives the whole app.
            if (r.Full)
            {
                _pqV2Active = r.PqV2Active;
                _hasPqDescriptors = r.HasPqDescriptors;
                if (r.LoadedWallets != null) _loadedWallets = r.LoadedWallets;
                try { _forward.OnTick(ForwardStatsFrom(r), _loadedWallets, true); }
                catch { /* forwarding failing must never stop this PC mining */ }
            }
            UpdatePqMenu();
            UpdateForwardMenu();

            MarkMode();
            PushToWindow(true);
        }

        /**
         * Bring a dead node back.
         *
         * Until now the app started bitcoind once, at launch, and if it ever
         * died the tray simply said "node not running" forever and the machine
         * quietly stopped contributing. That is what happened when the node
         * crashed: the PC sat idle with an error in a tooltip nobody was
         * looking at.
         *
         * Rate-limited to one attempt every thirty seconds. If the node is
         * crashing on startup, retrying in a tight loop would bury the reason
         * under thousands of log lines and hammer the disk.
         */
        /**
         * THE TRAY CAN ONLY PUT -randomxfastmode ON A NODE IT LAUNCHED.
         *
         * NodeArgs() is read at spawn, so a bitcoind that was already running
         * when this app started keeps whatever mode it was started in, for the
         * whole session. EnsureNode() adopts it deliberately -- starting a
         * second node on one data directory corrupts it -- and that is right.
         * What was missing is the step after: noticing that the node we adopted
         * is NOT in the mode the owner asked for, and doing something about it.
         *
         * Seen on a fleet machine 2026-09-19: a restart raced, the tray found a
         * node already up, adopted it, logged "not a rejected option, it will be
         * retried next start" -- correct, and the config kept fastmode=1 -- and
         * then mined all session at about a tenth of the machine's rate. The
         * retry never came, because nothing restarts the tray on an always-on
         * miner.
         *
         * So: if fast mode is wanted, the node is up, and it is running in light
         * mode with NO reason of its own for doing so, restart it once. A node
         * that refused fast mode for lack of memory says so in modereason, and
         * that case must be left alone -- restarting it would just fail again.
         * Once per session: if the restart does not take, something else is
         * wrong and looping would be worse than a slow miner.
         */
        void MaybeRestartAdoptedLightNode(Reading r)
        {
            if (_adoptedLightFixTried) return;
            if (!FastModeActive || !_nodeUp || r == null) return;
            if (_startedNode) return;              // we passed the flag ourselves
            // A NODE THAT IS NOT MINING HAS NO MODE, AND SAYS "light" ANYWAY.
            //
            // getcpuminerinfo documents `mode` as the mode the workers are
            // ACTUALLY HASHING IN. With no workers there is nothing to describe,
            // so it falls back to "light" with an empty modereason and
            // datasetprogress 0 -- which is byte-for-byte what an adopted
            // light-mode node looks like. Without this line the check cannot
            // tell "started without the flag" from "not mining yet", and it
            // restarts the second case: a perfectly good node, in fast mode,
            // killed for a mode reading that described nothing.
            //
            // Reproduced 2026-09-20 on a node started WITH -randomxfastmode and
            // simply idle: the tray logged "fast mode wanted but the node we
            // adopted is running in light mode; restarting it once" and bounced
            // it. On a machine where mining is also trying to start, that
            // restart lands underneath it.
            //
            // So judge the mode only when there is a worker whose mode it is.
            if (!r.Hashing || r.Threads <= 0) return;
            if (r.Mode != "light" || r.DatasetProgress != 0) return;
            if (SoloBlockedBySync()) return;       // not while the chain is still catching up

            _adoptedLightFixTried = true;
            Program.Note("fast mode wanted but the node we adopted is running in light mode; restarting it once so it starts with -randomxfastmode");
            var t = new Thread(() => { try { RestartNodeForStall(); } catch { } })
            { IsBackground = true };
            t.Start();
        }

        void ReviveNode()
        {
            if (_reviveBusy) return;
            if (--_reviveCooldown > 0) return;
            _reviveCooldown = 30;

            // Only start one if nothing is using OUR data directory. A node
            // that is alive but slow to answer must be waited for, never
            // duplicated: two bitcoind instances on one data directory corrupt
            // it. It must be OUR datadir, though -- asking whether any bitcoind
            // exists made this return immediately on every PC that also runs
            // PCoinWallet, so nothing ever revived the miner there.
            if (NodeOwnsOurDatadir()) return;

            _reviveBusy = true;
            var t = new Thread(() =>
            {
                try
                {
                    EnsureNode();
                    EnsureWalletLoaded();
                    ForwardNodeReady();
                    if (_nodeUp && _mining && !string.IsNullOrEmpty(_address)) OrderLevel();
                }
                catch { }
                finally { _reviveBusy = false; }
            })
            { IsBackground = true };
            t.Start();
        }

        // ---------- main window ----------

        [StructLayout(LayoutKind.Sequential)]
        struct MEMORYSTATUSEX
        {
            public uint dwLength, dwMemoryLoad;
            public ulong ullTotalPhys, ullAvailPhys, ullTotalPageFile, ullAvailPageFile,
                         ullTotalVirtual, ullAvailVirtual, ullAvailExtendedVirtual;
        }
        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        static extern bool GlobalMemoryStatusEx(ref MEMORYSTATUSEX s);

        /**
         * Physical memory available right now, in MiB, or -1 if it cannot be read.
         *
         * Available, not total: a 32 GB machine with 30 GB in use cannot host a
         * 2 GB dataset either, and quoting total would tell the owner they are
         * eligible right up until the allocation fails.
         *
         * -1 means unknown, and unknown is NOT treated as eligible.
         */
        static long AvailableMib()
        {
            try
            {
                var m = new MEMORYSTATUSEX();
                m.dwLength = (uint)Marshal.SizeOf(typeof(MEMORYSTATUSEX));
                if (!GlobalMemoryStatusEx(ref m)) return -1;
                return (long)(m.ullAvailPhys / (1024UL * 1024UL));
            }
            catch { return -1; }
        }

        /**
         * Turn fast mode on or off for this PC.
         *
         * The dataset is built by the NODE at startup, so the flag only takes
         * effect on a node restart. Saying so is the whole job here: a switch
         * that appears to do nothing for ten minutes is worse than one that
         * explains it will take a moment.
         */
        void SetFastMode(bool on)
        {
            // Clearing the suspension is part of turning it on: a user ticking
            // the box after a transient failure is asking for THIS session to
            // use fast mode, not only the next one.
            // A SUSPENDED SESSION LOOKS IDENTICAL TO AN UNCHANGED SETTING.
            // When a start failure suspends fast mode, `_fastMode` stays true --
            // the preference was never revoked, only ignored for this session --
            // so a user who ticks Fast mode back on hits `_fastMode == on` and
            // returns here. The suspension clears, FastModeActive flips to true
            // and the window starts SAYING fast mode, while the node it is
            // reporting on is still the light-mode one nobody restarted. The
            // display was the only thing that changed.
            bool resuming = on && _fastModeSuspended;
            if (on) _fastModeSuspended = false;
            if (_fastMode == on && !resuming) return;
            _fastMode = on;
            SaveConfig();
            Balloon("PCoin",
                on ? "Fast mode on. Restarting the node to build the table - mining resumes in a moment."
                   : "Fast mode off. Restarting the node.",
                false);
            var t = new Thread(() =>
            {
                try
                {
                    // Hold off the watchdog for the whole restart. This is the
                    // one moment the node is MEANT to be down, and ReviveNode()
                    // cannot tell a deliberate stop from a crash: it would see
                    // no bitcoind, call EnsureNode() from its own thread, and
                    // race this one into starting a SECOND bitcoind on a single
                    // data directory -- the corruption EnsureNode's own comment
                    // warns about. Reusing _reviveBusy keeps that to one flag
                    // rather than inventing a second thing to keep in step.
                    _reviveBusy = true;

                    // Stop mining first so no worker is mid-batch, then ask the
                    // node to stop. `stop` is a clean shutdown -- killing the
                    // process instead risks the unclean-shutdown rescan that
                    // EnsureNode already has to wait minutes for.
                    Cli("stopmining");
                    Cli("stop");
                    // Same correction as RestartNodeForStall: wait for OUR
                    // node to go, not for every bitcoind on the machine.
                    for (int i = 0; i < 120; i++)
                    {
                        if (!NodeOwnsOurDatadir()) break;
                        Thread.Sleep(1000);
                    }
                    _nodeUp = false;
                    // EnsureNode reads NodeArgs() afresh, so the new flag is
                    // picked up here without any other plumbing.
                    EnsureNode();

                    // If the node refused to come back, put the setting back and
                    // start it again without the flag.
                    //
                    // Core rejects an UNKNOWN -argument at startup and exits, so
                    // a tray that is newer than its bundled node -- or a user who
                    // copied a new PCoinTray.exe over an old install -- would
                    // otherwise turn a checkbox into a permanently dead node,
                    // with the cause invisible. Reverting costs one more restart
                    // and cannot leave the machine worse than it started.
                    if (!_nodeUp && on)
                    {
                        // THE SAME DISCRIMINATOR THE STARTUP PATH USES, FOR THE
                        // SAME REASON. "It did not come back" is not "it rejects
                        // the option": a datadir lock still held by the old
                        // process, a slow disk, antivirus and a genuinely
                        // unknown argument all look identical from here. This
                        // site used to persist fastmode=0 on all of them, which
                        // is the sticky-fastmode bug v1.4.27 fixed at startup --
                        // one machine sat at about an eighth of its rate until
                        // somebody noticed by hand. Ask the binary instead, and
                        // only write the preference off when it really lacks the
                        // option. Anything else is suspended for this session,
                        // so the next start tries again.
                        OptionSupport support = ProbeFastModeOption();
                        if (support == OptionSupport.Absent)
                        {
                            Program.Note("fast mode: this bitcoind does not list -randomxfastmode, reverting");
                            _fastMode = false;
                            _fastModeSuspended = false;
                            SaveConfig();
                            EnsureNode();
                            Balloon("PCoin",
                                    "This node does not support fast mode yet, so it has been "
                                    + "turned back off. Mining continues normally.", true);
                        }
                        else
                        {
                            Program.Note("fast mode: node did not come back (binary reports the option "
                                         + support + "); suspending for this session only");
                            _fastModeSuspended = true;   // session only; never written
                            EnsureNode();
                            Balloon("PCoin",
                                    "The node did not restart in fast mode just now, so mining has "
                                    + "resumed without it. Your setting is unchanged and it will be "
                                    + "tried again next time PCoin starts.", true);
                        }
                    }

                    if (_nodeUp && _mining) SetMode(_percent);
                }
                catch (Exception ex) { Program.Note("fast-mode restart: " + ex.Message); }
                // Must be a finally: leaving this set on the way out through an
                // exception would disable the node watchdog for the rest of the
                // session, turning a one-off restart failure into a machine that
                // never recovers a node again.
                finally { _reviveBusy = false; }
            }) { IsBackground = true, Name = "pcoin-fastmode" };
            t.Start();
        }

        void ShowWindow()
        {
            try
            {
                if (_window == null)
                {
                    _window = new MinerWindow(
                        _history,
                        pct => SetMode(pct),
                        pct => PickCores(pct, false),
                        () => PickAutomatic(false),
                        () => OnRecoveryPhrase(),
                        () => { try { Process.Start("explorer.exe", _dir); } catch { } },
                        () => OpenForwardSettings(),
                        () => OnAckProbe(),
                        on => SetFastMode(on),
                        url => SetPool(url),
                        () => RunUpdater());
                }
                // Push what we already know before showing it, so the banner is
                // there on the first paint rather than appearing a moment later.
                PushUpdateToWindow();
                _window.Reveal();
                PushToWindow(_nodeUp);
            }
            catch (Exception ex)
            {
                // Never let a UI problem take the miner down with it: the tray
                // icon and the node have to keep working regardless.
                _window = null;
                MessageBox.Show("The PCoin Miner window could not be opened.\r\n\r\n" + ex.Message,
                                "PCoin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        void PushToWindow(bool nodeUp)
        {
            if (_window == null || !_window.IsVisible) return;
            try
            {
                var s = new MinerSnapshot
                {
                    Tuning = Tuning ? (_calibStatus ?? "Auto-tuning...") : "",
                    NodeUp = nodeUp,
                    Hashing = nodeUp && _hashing,
                    WantMining = _mining,
                    Percent = _percent,
                    CoresPicked = _chosenCores > 0,
                    Threads = _threads,
                    Cores = _cores,
                    Peers = _peers,
                    Hashrate = _hashrate,
                    Height = _height,
                    Headers = _headers,
                    BlocksFound = _blocksFound,
                    Progress = _progress,
                    Syncing = _syncing,
                    Difficulty = _difficulty,
                    NetworkHashps = _networkHps,
                    MeasuredHashrate = _measuredHps,
                    PoolMining = _poolMining,
                    PoolUrl = _poolUrl,
                    PoolState = _poolState,
                    PoolStatus = _poolStatus,
                    SharesAccepted = _sharesAccepted,
                    SharesRejected = _sharesRejected,
                    LastShareAgeSec = (_poolMining && _lastShareMs >= 0)
                        ? (int)((_shareClock.ElapsedMilliseconds - _lastShareMs) / 1000)
                        : -1,
                    Address = _address,
                    HasPhrase = _phrase != null,
                    PhraseBalance = _balPhraseText,
                    OldBalance = _balOldText,
                    NodeVersion = _nodeVersion,
                    FastMode = FastModeActive,
                    AvailableMib = AvailableMib(),
                    Problem = _problem,
                    Forward = ForwardForDisplay(nodeUp)
                };
                if (--_procTick <= 0 || _nodePid == 0)
                {
                    _procTick = 15;
                    MinerWindow.FillProcessInfo(s);
                    _nodePid = s.NodePid;
                    _nodeMemMb = s.NodeMemoryMb;
                    _nodeUptime = s.NodeUptime;
                }
                else
                {
                    s.NodePid = _nodePid;
                    s.NodeMemoryMb = _nodeMemMb;
                    s.NodeUptime = _nodeUptime;
                }
                _window.Apply(s);
            }
            catch { }
        }

        /**
         * Show what each wallet holds, itemised.
         *
         * The two balances are never added into one number: "backed up by your
         * phrase" and "in the old wallet with no phrase" are different kinds of
         * money to the person who owns them. A balance that cannot be read says
         * so rather than showing zero - somebody looking at their own coins must
         * never be shown a zero that means "I do not know".
         */
        void UpdateBalances()
        {
            if (!_nodeUp || _balanceBusy) return;
            if (--_balanceTick > 0) return;
            _balanceTick = 5;                        // roughly every 15 seconds
            _balanceBusy = true;

            var t = new Thread(() =>
            {
                string hd = null, old = null;
                try
                {
                    double trusted, immature;
                    if (_phrase != null && !string.IsNullOrEmpty(_phrase.Wallet))
                    {
                        hd = _seed.Balances(_phrase.Wallet, out trusted, out immature)
                            ? "Backed up by your phrase: " + Coins(trusted) + Maturing(immature)
                            : "Backed up by your phrase: (cannot read)";
                    }
                    if (_seed.Balances(WALLET_MAIN, out trusted, out immature))
                    {
                        old = (_phrase == null ? "Balance: " : "Old wallet, no phrase: ")
                            + Coins(trusted) + Maturing(immature);
                    }
                }
                catch { }

                try
                {
                    _sync.BeginInvoke(new Action(() =>
                    {
                        _miBackedUp.Visible = hd != null;
                        if (hd != null) { _miBackedUp.Text = hd; _balPhraseText = hd; }
                        _miOldWallet.Visible = old != null;
                        if (old != null) { _miOldWallet.Text = old; _balOldText = old; }
                        _balanceBusy = false;
                        PushToWindow(_nodeUp);
                    }));
                }
                catch { _balanceBusy = false; }
            })
            { IsBackground = true };
            t.Start();
        }

        static string Coins(double v)
        {
            return v.ToString("#,##0.########", CultureInfo.InvariantCulture) + " PCN";
        }

        //! Coinbase output cannot be spent for 100 blocks, so newly mined coins
        //! are reported separately rather than folded into a spendable total.
        static string Maturing(double immature)
        {
            return immature > 0 ? "  (+" + Coins(immature) + " still maturing)" : "";
        }

        //! Once for each pool and each start of the app: nobody looks into the
        //! tray menu of a miner that has been set up, and a pool that says no goes
        //! on saying no.
        void NotePoolRefusal()
        {
            if (!_poolMining || PoolTalk.Working(_poolStatus)) { if (_poolMining) _refusalTold = ""; return; }
            if (!PoolTalk.Refused(_poolState) || _refusalTold == _poolUrl) return;
            _refusalTold = _poolUrl;
            Program.Note("not mining: " + _poolUrl + " - " + PoolTalk.Reason(_poolStatus));
            Balloon("PCoin is not mining", _poolUrl + " refuses this PC, so nothing is mined and nothing is paid. "
                    + "Open PCoin Miner and choose another pool or Solo.", true);
        }

        void ShowStatusBalloon()
        {
            _icon.BalloonTipTitle = "PCoin Miner";
            _icon.BalloonTipText = _nodeUp
                ? _miStatus.Text + "\n" + _miChain.Text + "\n" + _miEarned.Text
                : "The PCoin node is not running.";
            _icon.ShowBalloonTip(5000);
        }

        void ShowAbout()
        {
            MessageBox.Show(
                "This PC is running a PCoin node and can mine PCoin (PCN).\n\n" +
                "Mining uses spare CPU time to help secure the PCoin blockchain. " +
                "You control it: right-click the tray icon to change how many cores " +
                "it uses, or choose \"Not mining\" to stop entirely.\n\n" +
                "Payout address:\n" + (_address == "" ? "(none yet)" : _address) + "\n\n" +
                (_phrase == null
                    ? "This wallet has NO recovery phrase. If Windows is reinstalled, the coins are gone. " +
                      "Use \"Set up a recovery phrase...\" in the tray menu.\n\n"
                    : "This wallet is backed up by a 12-word recovery phrase. Keep the paper safe.\n\n") +
                "Website: https://pc.am",
                "About PCoin Miner", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        /**
         * Uninstall, from the tray.
         *
         * The same uninstall.ps1 the Settings > Apps button runs -- one code
         * path, so the two cannot drift into removing different things.
         *
         * What this does NOT do is remove anything itself. The uninstaller has
         * to stop this process and delete the folder this executable is running
         * from, and a program cannot delete its own running image on Windows.
         * So it launches the script and exits immediately, leaving the script
         * to wait for the process to go.
         *
         * The wallet warning is spelled out here rather than left to the
         * console the script prints to: on a machine where the tray was
         * launched from a shortcut there may be no console visible at all, and
         * "where did my coins go" is not a question to answer afterwards.
         */
        void OnUninstall()
        {
            string script = Path.Combine(_dir, "uninstall.ps1");
            if (!File.Exists(script))
            {
                MessageBox.Show(
                    "The uninstaller is not in this folder:\n" + script + "\n\n" +
                    "This install predates it. Re-run the installer once to get it, " +
                    "or remove PCoin from Settings > Apps if it is listed there.",
                    "Uninstall PCoin", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            if (MessageBox.Show(
                    "Remove PCoin from this PC?\n\n" +
                    "Mining stops, the node shuts down, and the program is removed.\n\n" +
                    "Your wallet is NOT deleted. The recovery phrase and wallet file " +
                    "are copied to a folder in your user profile first, and the " +
                    "uninstaller tells you exactly where.\n\n" +
                    "Windows will ask for permission, because removing the logon task " +
                    "and firewall rule needs it.",
                    "Uninstall PCoin", MessageBoxButtons.YesNo, MessageBoxIcon.Warning,
                    MessageBoxDefaultButton.Button2) != DialogResult.Yes)
                return;

            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "powershell.exe",
                    Arguments = "-NoProfile -ExecutionPolicy Bypass -File \"" + script +
                                "\" -InstallDir \"" + _dir + "\" -Yes",
                    UseShellExecute = true,
                    WorkingDirectory = Path.GetTempPath()
                };
                Process.Start(psi);
            }
            catch (Exception ex)
            {
                MessageBox.Show("Could not start the uninstaller:\n" + ex.Message,
                    "Uninstall PCoin", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            // Leave without stopping the node: the uninstaller asks it to stop
            // properly (bitcoin-cli stop) and waits for it. Killing it here
            // would race that, and a hard-killed node is the one that needs a
            // reindex afterwards.
            _timer.Stop();
            _icon.Visible = false;
            _icon.Dispose();
            Application.Exit();
        }

        void Quit()
        {
            try { SystemEvents.PowerModeChanged -= OnPowerModeChanged; } catch { }
            // Tell forwarding we are going. It never starts a new build after
            // this; a transaction already committed to disk is picked up and
            // resolved by the next start, which is the whole point of writing
            // the record before the broadcast.
            try { _forward.Shutdown(); } catch { }
            try { Cli("stopmining"); } catch { }
            // Only shut the node down if this app was the one that started it.
            // A node that was already running belongs to someone else.
            if (_startedNode)
            {
                try
                {
                    Cli("stop");
                    if (_node != null) _node.WaitForExit(20000);
                }
                catch { }
            }
            _timer.Stop();
            _icon.Visible = false;
            _icon.Dispose();
            Application.Exit();
        }

        // ---------- helpers ----------

        //! An order to the miner. They go out one after the other (_orderGate), so one
        //! that hangs would hold back "Stop mining" too: it is given up after a while.
        void Order(string args)
        {
            var took = Stopwatch.StartNew();
            Cli(args, ORDER_LIMIT_MS);
            if (took.ElapsedMilliseconds > 5000)
                Program.Note("an order to the node took " + took.ElapsedMilliseconds / 1000 + " s: " + args.Split(' ')[0]);
        }
        const int ORDER_LIMIT_MS = 30000;

        //! Run bitcoin-cli and return stdout, or null if the call failed. Some commands
        //! may take minutes (loading a wallet), so only an order has a limit.
        string Cli(string args, int limitMs = 0)
        {
            try
            {
                // CommonArgs(), never NodeArgs(): see the comment on both.
                string full = CommonArgs();
                full = (full.Length == 0 ? "" : full + " ") + args;
                string exe = CliExe();
                // SAY IT ONCE. A missing bitcoin-cli.exe made every command a
                // silent no-op: nothing on screen, nothing in the log, and a
                // tray that looked like it was working. Once per session is
                // enough to make the cause findable without filling the log.
                if (!File.Exists(exe))
                {
                    if (!_cliMissingLogged)
                    {
                        _cliMissingLogged = true;
                        Program.Note("cannot find bitcoin-cli.exe next to the app or in bin\\ (" + exe
                                     + ") -- no command can be sent to the node, so mining cannot be started");
                    }
                    return null;
                }
                var psi = new ProcessStartInfo(exe, full)
                {
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    WorkingDirectory = _dir
                };
                using (var p = Process.Start(psi))
                {
                    if (limitMs > 0)
                    {
                        p.BeginOutputReadLine();     // read away, nobody needs it
                        p.BeginErrorReadLine();
                        if (p.WaitForExit(limitMs)) return p.ExitCode == 0 ? "" : null;
                        try { p.Kill(); } catch { }
                        return null;
                    }
                    string outp = p.StandardOutput.ReadToEnd();
                    p.StandardError.ReadToEnd();
                    if (!p.WaitForExit(20000)) { try { p.Kill(); } catch { } return null; }
                    return p.ExitCode == 0 ? outp : null;
                }
            }
            catch { return null; }
        }

        //! Pull a numeric JSON field out without needing a JSON library.
        static double Num(string json, string key)
        {
            var m = Regex.Match(json, "\"" + key + "\"\\s*:\\s*(true|false|-?[0-9.eE+]+)");
            if (!m.Success) return 0;
            string v = m.Groups[1].Value;
            if (v == "true") return 1;
            if (v == "false") return 0;
            double d;
            return double.TryParse(v, NumberStyles.Float, CultureInfo.InvariantCulture, out d) ? d : 0;
        }

        static string Truncate(string s)
        {
            // NotifyIcon.Text throws above 63 characters on older frameworks.
            return s.Length <= 62 ? s : s.Substring(0, 62);
        }

        //! Draw the tray icon at runtime so no .ico file has to ship.
        // The PCoin mark: a struck coin, drawn from the same geometry as the
        // Android drawables and the website SVG (scratchpad/make_icons.ps1 is
        // the source those are generated from). Kept as code rather than an
        // embedded .ico because the tray needs two tinted states and build.bat
        // compiles a bare file list with no resource step.
        //
        // Coordinates are the 108-unit icon canvas of which only the middle 72
        // is ever shown, mapped onto whatever pixel size the shell asks for.
        static Icon MakeIcon(Color disc, Color glyph)
        {
            const int Px = 32;
            using (var bmp = new Bitmap(Px, Px))
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                g.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;

                // 108-canvas -> pixels, showing the central 72 window.
                float s = Px / 72f;
                g.ScaleTransform(s, s);
                g.TranslateTransform(-18f, -18f);

                using (var field = new SolidBrush(disc))
                using (var mark = new SolidBrush(glyph))
                {
                    g.FillEllipse(field, 18f, 18f, 72f, 72f);

                    // milled edge: 16 teeth, each half of its 22.5 degree step
                    const float ringIn = 27.5f - 6.5f / 2f;
                    const float ringOut = 27.5f + 6.5f / 2f;
                    for (int i = 0; i < 16; i++)
                    {
                        float a0 = -90f + i * (360f / 16f);
                        using (var p = new System.Drawing.Drawing2D.GraphicsPath())
                        {
                            p.AddArc(54f - ringOut, 54f - ringOut, ringOut * 2, ringOut * 2, a0, 11.25f);
                            p.AddArc(54f - ringIn, 54f - ringIn, ringIn * 2, ringIn * 2, a0 + 11.25f, -11.25f);
                            p.CloseFigure();
                            g.FillPath(mark, p);
                        }
                    }

                    g.FillEllipse(mark, 54f - 21f, 54f - 21f, 42f, 42f);

                    // four-point star, struck back out of the face in the field
                    // colour -- at 16px a cut star still reads, a thin one does not
                    var star = new PointF[8];
                    for (int i = 0; i < 8; i++)
                    {
                        double r = (i % 2 == 0) ? 15.5 : 5.5;
                        double a = (-90 + i * 45) * Math.PI / 180.0;
                        star[i] = new PointF((float)(54 + r * Math.Cos(a)), (float)(54 + r * Math.Sin(a)));
                    }
                    g.FillPolygon(field, star);
                }

                IntPtr h = bmp.GetHicon();
                try { return (Icon)Icon.FromHandle(h).Clone(); }
                finally { DestroyIcon(h); }
            }
        }

        // GetHicon allocates an icon handle the GC never frees. One leak per
        // call is harmless, but this runs on every theme change on some shells.
        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        static extern bool DestroyIcon(IntPtr hIcon);
    }
}
