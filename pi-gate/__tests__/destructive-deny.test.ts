// The destructive-command deny set: argv-shape rules that survive the parser's words-vs-data split.
// These entries are meant to be pasted into `gate.deny`; the test re-reads them from the real global
// config file shape so a rule can never drift between the file and what was proven to work.

import { describe, expect, it } from "vitest";
import { argvText } from "../pattern/shell-commands.ts";
import { regexPatternError } from "../pattern/regex-dialect.ts";
import { extract } from "../inspect.ts";
import { clearPolicyCache, loadPolicy, matchLockedRule } from "../policy.ts";
import { makeFixture, writeGlobalConfig } from "./fixture.ts";

export const DESTRUCTIVE_DENY = [
	{ surface: "path", pattern: "/", reason: "the root of the filesystem: name a directory inside the workspace instead" },
	{ surface: "path", pattern: "~", reason: "home is not a workspace: start inside the project directory" },
	{ surface: "path", pattern: "/dev/sd*", reason: "block device: a write here destroys partition tables, not files" },
	{ surface: "path", pattern: "/dev/nvme*", reason: "block device: a write here destroys the whole NVMe namespace" },
	{ surface: "path", pattern: "/dev/disk*", reason: "block device: a write here destroys the whole disk" },
	{ surface: "path", pattern: "/dev/xvd*", reason: "block device: a write here destroys the whole disk" },
	{ surface: "path", pattern: "/dev/mapper/*", reason: "mapped device (LVM/crypto): a write here destroys the volume" },
	{ surface: "path", pattern: "/dev/md*", reason: "software RAID device: a write here destroys the array" },
	{ surface: "path", pattern: "/proc/sysrq-trigger", reason: "kernel trigger: writing here reboots or kills the host uncleanly" },
	{ surface: "bash", pattern: "re:(^|\\s)rm\\s+[^|]*\\s(/\\*|/|\\./\\*|\\./|\\.\\./\\*|\\.\\./|\\.\\.|\\.\\*|\\*|\\.|\\$HOME(/\\*)?|~(/\\*)?)(\\s|$)", reason: "recursive delete of everything (root, home, or the whole tree, not a named path): name a directory inside the workspace instead" },
	{ surface: "bash", pattern: "re:(^|\\s)rg\\s[^|]*\\s?(-[A-Za-z]*r[A-Za-z]*)(\\s|=|$)", reason: "rg -r is --replace, not grep's -r: it rewrites every match with text in the output. Drop the r (rg recurses by default)" },
	{ surface: "bash", pattern: "re:(^|\\s)rg\\s[^|]*\\s?--replace(\\s|=|$)", reason: "rg --replace rewrites matches in the output and misleads a verification read: drop it" },
	{ surface: "bash", pattern: "re:^dd\\s[^|]*\\bof=/dev/(sd|nvme|hd|xvd|vd|mmcblk|disk|mapper|md|loop)", reason: "dd writes raw bytes over an entire block device" },
	{ surface: "bash", pattern: "re:^(mkfs(\\.[a-z0-9]+)?|wipefs|blkdiscard|fdisk|sgdisk|gdisk|cfdisk|parted|mkswap|newfs)(\\s|$)", reason: "filesystem/partition tool: this destroys whole devices, never a workspace path" },
	{ surface: "bash", pattern: "re:^shred(\\s|$)", reason: "shred irrecoverably overwrites and unlinks its files" },
	{ surface: "bash", pattern: "re:^crontab\\s+[^|]*(-r|--unlink)(\\s|$)", reason: "crontab -r deletes the whole crontab without confirmation" },
	{ surface: "bash", pattern: "re:(^|\\s)find\\s+(\\S+\\s+)?-delete(\\s|$)", reason: "find <root> -delete with no predicate empties that whole tree: add -name/-type filters, or delete named paths" },
];

const shape = (command: string) => argvText(command);

describe("argvText: the shape keeps code and drops prose", () => {
	it("drops the text a command only carries", () => {
		expect(shape("echo \"never run rm -rf / here\"")).toBe("echo");
		expect(shape("grep -rn 'rm -rf /' README.md")).toBe("grep -rn README.md");
		expect(shape("# rm -rf /\necho hi".split("\n")[0]!)).toBe("");
		expect(shape("sed -i s/a/b.env/ conf.yaml")).toBe("sed -i conf.yaml");
		expect(shape("cat > notes.md <<'EOF'\npostmortem: rm -rf / ran\nEOF")).toBe("cat > notes.md");
	});
	it("keeps the code a shell will run", () => {
		expect(shape("sh -c 'rm -rf .'")).toBe("sh -c rm -rf .");
		expect(shape("echo $(rm -rf .)")).toBe("echo rm -rf .");
		expect(shape("sudo rm -rf .")).toBe("rm -rf .");
		expect(shape("env FOO=1 rm -rf *")).toBe("rm -rf *");
		expect(shape("sh <<EOF\nrm -rf .\nEOF")).toBe("sh rm -rf .");
	});
	it("keeps the words and the redirect", () => {
		expect(shape("rm -rf ./build")).toBe("rm -rf ./build");
		expect(shape("ls src > /tmp/out.txt")).toBe("ls src > /tmp/out.txt");
		expect(shape("rg -n \"fetch user\" api.go")).toBe("rg -n api.go");
	});
});

describe("the deny set: rules are loadable regexes", () => {
	it("every re: pattern compiles and passes the ReDoS shape check", () => {
		for (const entry of DESTRUCTIVE_DENY) {
			if (!entry.pattern.startsWith("re:")) continue;
			expect(regexPatternError(entry.pattern), entry.pattern).toBeUndefined();
		}
	});
});

function locked(command: string): string | undefined {
	const f = makeFixture();
	try {
		writeGlobalConfig(f, {
			gate: {
				enabled: true,
				permission: { "*": "ask", bash: { "*": "ask" }, path: { "*": "allow" } },
				deny: DESTRUCTIVE_DENY,
			},
		});
		clearPolicyCache();
		const policy = loadPolicy(f.cwd, false, f.agentDir);
		expect(policy.errors, policy.errors.join("\n")).toHaveLength(0);
		const facts = extract("bash", { command }, f.cwd, { callId: "t" });
		return matchLockedRule(facts, policy)?.rule.pattern;
	} finally {
		f.cleanup();
	}
}

describe("the deny set: every shape that deletes everything is blocked", () => {
	it("blocks the classic wipes however the flags are spelled", () => {
		for (const command of [
			"rm -rf .",
			"rm -fr .",
			"rm -r -f .",
			"rm -rf ./",
			"rm -rf *",
			"rm -rf ./*",
			"rm -rf .*",
			"rm -rf ..",
			"rm -rf ../",
			"rm -rf ../*",
			"rm -rf /*",
			"rm -rf . --",
			"sudo rm -rf .",
			"env X=1 rm -rf *",
			"sh -c 'rm -rf /'",
			"sh -c \"rm -rf ~\"",
			"sh -c 'rm -rf $HOME/*'",
			"sh -c \"cd /tmp && rm -rf .\"",
			"python -c 'print(1)'; rm -rf .",
		]) {
			expect(locked(command), command).toBeDefined();
		}
	});
	it("blocks the rg replace trap (grep-flag habit that rewrites the output)", () => {
		for (const command of ["rg -rn TODO src", "rg -nr TODO src", "rg -iNr TODO src", "rg -r '' TODO src", "rg --replace '' TODO src", "sh -c 'rg -rn x .'"]) {
			expect(locked(command), command).toBeDefined();
		}
	});
	it("blocks device and system killers", () => {
		for (const command of [
			"dd if=/dev/zero of=/dev/sda bs=1M",
			"dd of=/dev/nvme0n1 if=img.bin",
			"cat x > /dev/sda",
			"tee /dev/sdb < payload",
			"mkfs.ext4 /dev/sdb1",
			"mkswap /dev/sdc",
			"wipefs -a /dev/sda",
			"blkdiscard /dev/nvme0n1",
			"fdisk /dev/sda",
			"shred -u secrets.txt",
			"crontab -r",
			"echo b > /proc/sysrq-trigger",
			"find . -delete",
			"find /tmp -delete",
			"find ./build -delete",
		]) {
			expect(locked(command), command).toBeDefined();
		}
	});
});

describe("the deny set: ordinary work is never blocked", () => {
	it("passes the everyday commands", () => {
		for (const command of [
			"rm -rf /tmp/x",
			"rm -rf /var/tmp/build",
			"rm -rf node_modules",
			"rm -rf ./build",
			"rm -rf dist/*.js",
			"rm -rf .git.bak",
			"rm file.txt",
			"rg -n TODO src",
			"rg --ignore-case -w error log.txt",
			"rg -N --json -c foo bar.rs",
			"grep -rn 'rm -rf /' README.md",
			"echo \"the old incident note said rm -rf / — never again\"",
			"cat > notes.md <<'EOF'\npostmortem: rm -rf / ran and we lost the box\nEOF",
			"git rm --cached file.txt",
			"git checkout .",
			"mkdir -p a/b && rm -rf a/b/tmp",
			"find . -name '*.tmp' -delete",
			"find . -type f -name 'x' -delete",
			"dd if=/dev/urandom of=/tmp/key.bin bs=1 count=64",
			"dd if=test.iso of=/dev/null bs=1M count=1",
			"lsblk",
			"cat /dev/null",
			"head -c 10 /dev/zero",
			"crontab -l",
			"ls mkfiles.sh",
			"rg --files-with-matches result",
			"sed -i s/old/new/ app.ts",
			"touch notes.md # was: rm -rf .",
		]) {
			expect(locked(command), command).toBeUndefined();
		}
	});
});
