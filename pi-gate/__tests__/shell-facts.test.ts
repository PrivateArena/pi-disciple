import { describe, expect, it } from "vitest";
import { extract, NON_LOCATING_COMMANDS, PATTERN_ARG_COMMANDS, redirectTargets, shellSegments } from "../inspect.ts";
import { expandHome, isWrappedSegment } from "../match.ts";

const CWD = "/repo";
const CALL = { callId: "facts-1" };
const HOME = expandHome("~");

function paths(command: string): string[] {
	return extract("bash", { command }, CWD, CALL).paths;
}

/**
 * The false-positive corpus. Every case here is a call that produced a path fact under the root or under
 * home, and so answered to a rule that was written about walking the filesystem — including the calls that
 * were actually blocked in a real session (`false-positive-calls.test.ts` keeps the verbatim originals).
 *
 * The rule the extractor now follows: a location comes from argv or from a redirect, and never from text the
 * command carries — a heredoc body, a comment, a quoted sentence, an argument of a command that cannot open a
 * file.
 */
describe("path facts — text a command carries is not a location", () => {
	it("reads a heredoc body as the text it is", () => {
		// The bug that cost a session its report: prose about throughput named the root.
		expect(paths("cat >> /tmp/orch/01.md <<'EOF'\nbaseline 4,800 rps / 200 ms p99, SSR /note is 13.1 cores\nEOF")).toEqual(["/tmp/orch/01.md"]);
		// A report that mentions a secret file is not a call that touches it.
		expect(paths("cat >> /tmp/orch/01.md <<'EOF'\nnever commit the .env file, nor ~/.ssh/id_rsa\nEOF")).toEqual(["/tmp/orch/01.md"]);
		// Source written through a heredoc keeps its own comment openers to itself.
		expect(paths("cat > /tmp/x.go <<'EOF'\npackage main\n\n// walk find / is too broad\nfunc main() {}\nEOF")).toEqual(["/tmp/x.go"]);
		expect(paths("cat > /tmp/x.js <<'EOF'\n/** 200 / 200 / 429 */\nexport const a = 1;\nEOF")).toEqual(["/tmp/x.js"]);
	});

	it("does not read a heredoc's delimiter as a file it redirects from", () => {
		expect(paths("cat > /tmp/x.md <<'MARK'\nbody\nMARK")).toEqual(["/tmp/x.md"]);
		expect(redirectTargets("cat > /tmp/x.md <<'MARK'\nbody\nMARK")).toEqual(["/tmp/x.md"]);
	});

	it("gives up on the facts of a body in call text flattened onto one line", () => {
		// What the extractor used to see: `segmentCommands` output normalised, so the body's newlines were gone.
		const flattened = extract("bash", { command: "cat >> /tmp/x.md <<'EOF'\nsome prose / with ~ and $HOME inside\nEOF" }, CWD, CALL);
		expect(shellSegments(flattened).length).toBeGreaterThan(0);
		expect(flattened.paths).toEqual(["/tmp/x.md"]);
	});

	it("reads a comment as the text it is", () => {
		expect(paths("echo hi # note: find / is too broad")).toEqual([]);
		expect(paths("grep -rn x src # never search ~ or $HOME")).toEqual([]);
		// A `#path` is a colour, an anchor or a tag: only a `#` that starts a word opens a comment.
		expect(paths("cat style.css # the colour color=#fff is not a file")).toEqual(["/repo/style.css"]);
	});

	it("will not reach across a newline to find a redirect's file", () => {
		expect(paths('grep -rn "a > b" src/*.go')).toEqual(["/repo/src/*.go", "/repo/src"]);
		expect(paths("cat notes.md > hits.txt")).toEqual(["/repo/notes.md", "/repo/hits.txt"]);
		// A `>` in a string names no file, so the facts are the two real arguments.
		expect(paths('sed -n "/start/,/end/p" notes.md')).toEqual(["/repo/notes.md"]);
	});

	it("does not treat a quoted word with whitespace as a location", () => {
		expect(paths('grep -rn "use ~ for home" src')).toEqual([]);
		expect(paths('awk "{print $1}" data.csv')).toEqual(["/repo/data.csv"]);
		// Anchored, and the space is in the name: that is a file.
		expect(paths('cat "/tmp/my report.md"')).toEqual(["/tmp/my report.md"]);
		// The trade, written down: a directory whose name holds a space is read as prose, so the gate asks
		// about the call through `bash` instead of the location. A quoted spelling with a space in a folder
		// segment is the one shape this rule gives up, and naming a file that does not exist is no access.
		expect(paths("cp -r 'data sets/raw' out/")).toEqual(["/repo/out"]);
	});

	it("knows a single-quoted word is the shell's own do-not-expand", () => {
		// `grep '~' f` searches a character; `find '$HOME' x` walks a directory that does not exist.
		expect(paths("grep '~' notes.md")).toEqual(["/repo/notes.md"]);
		expect(paths("cat '$HOME/.aws/credentials'")).toEqual([]);
		expect(paths("grep -rn x 'src/*.env'")).toEqual([]);
		expect(paths("find . -name '*.env'")).toEqual([]);
		// Double quotes expand, and a plain quoted path is still the file the author named.
		expect(paths('cat "$HOME/.gitconfig"')).toEqual([`${HOME}/.gitconfig`]);
		expect(paths("cat '/etc/shadow'")).toEqual(["/etc/shadow"]);
	});

	it("reads a shell body as the program it runs, and a language body as text it does not", () => {
		// `sh` runs what the heredoc hands it, so the operands inside are the call's own.
		expect(paths("sh <<'EOF'\ncat /etc/shadow\nEOF")).toEqual(["/etc/shadow"]);
		expect(paths("bash <<'EOF'\necho hi > /tmp/pwn\nEOF")).toEqual(["/tmp/pwn"]);
		// A Python body is code whose strings may be paths, messages or regexes, and no reader can tell. The
		// facts stay out, and `isWrappedSegment` catches the call as the wrapper that `-c` already is.
		expect(paths("python3 - <<'PY'\nopen('/tmp/stolen','w').write(open('/etc/shadow').read())\nPY")).toEqual([]);
		expect(isWrappedSegment("python3 - <<'PY'\nopen('/tmp/stolen','w')\nPY")).toBe(true);
		expect(isWrappedSegment("cat > /tmp/x <<'PY'\nopen('/tmp/stolen','w')\nPY")).toBe(false);
	});

	it("keeps the trade-offs it documents", () => {
		// An anchored spelling is a location however it is quoted: a secret under a folder with a space in the
		// name is the case a `*.env` rule exists for.
		expect(paths('cat "/my docs/.env"')).toEqual(["/my docs/.env"]);
		expect(paths('cat "${HOME}/.ssh/my keys/id_rsa"')).toEqual([`${HOME}/.ssh/my keys/id_rsa`]);
		// A command substitution runs, so the file it reads is a fact even inside a word that is only its result.
		expect(paths('cat "$(cat ~/.ssh/id_rsa)"')).toContain(`${HOME}/.ssh/id_rsa`);
		// Bundled short flags still put the pattern in the flag, so the first positional is the file.
		expect(paths("grep -ne secret ~/.aws/credentials")).toEqual([`${HOME}/.aws/credentials`]);
	});

	it("names no location for a command whose arguments are only printed", () => {
		expect(NON_LOCATING_COMMANDS).toContain("echo");
		expect(paths("echo /etc/shadow")).toEqual([]);
		expect(paths("echo 1 / 2")).toEqual([]);
		expect(paths("printf '%s\\n' a/b/c")).toEqual([]);
		// …but a redirect off the same command is a real write.
		expect(paths("echo secret > /tmp/leak.txt")).toEqual(["/tmp/leak.txt"]);
		expect(paths("echo /etc/shadow > /tmp/list.txt")).toEqual(["/tmp/list.txt"]);
		// …and a pipe into `xargs` makes the printed words the next command's operands.
		expect(paths("printf '%s\\n' /etc/shadow | xargs cat")).toEqual(["/etc/shadow"]);
		expect(paths("echo ~/secrets | xargs rm")).toEqual([`${HOME}/secrets`]);
	});

	it("names no location for the word that is a pattern or a script", () => {
		expect(PATTERN_ARG_COMMANDS).toContain("grep");
		// The first positional of the search family is what to look for, not what to read.
		expect(paths("grep -rn secret /var/log/app.log")).toEqual(["/var/log/app.log"]);
		expect(paths("grep ~/.ssh/id_rsa notes.txt")).toEqual(["/repo/notes.txt"]);
		expect(paths("sed -i.bak s/a/b.env/ config.yaml")).toEqual(["/repo/config.yaml"]);
		expect(paths("awk -F: {print} /etc/passwd")).toEqual(["/etc/passwd"]);
		// `-e` puts the pattern in a flag argument, so the first positional is a file again.
		expect(paths("grep -e secret ~/.ssh/id_rsa")).toContain(`${HOME}/.ssh/id_rsa`);
		expect(paths("sed -f scripts/fix.sed config.yaml")).toEqual(["/repo/scripts/fix.sed", "/repo/config.yaml"]);
		// A head that is not in the list keeps every positional a candidate: `cat` opens each one.
		expect(paths("cat /etc/shadow /etc/hosts")).toEqual(["/etc/shadow", "/etc/hosts"]);
	});

	it("keeps a separator used as a delimiter out of the root's facts", () => {
		expect(paths("tr '/' '\\n' < list.txt")).toEqual(["/repo/list.txt"]);
		expect(paths('grep -vi "// " src/*.go')).toEqual(["/repo/src/*.go", "/repo/src"]);
		expect(paths('grep "*/" src/*.c')).toEqual(["/repo/src/*.c", "/repo/src"]);
		// Unquoted, the same shape IS the root named as an argument, and a rule must see it.
		expect(paths("find / -name x")).toContain("/");
	});

	it("leaves a command substitution to its own words", () => {
		// The substitution runs a command: its arguments are the shell's business, and its result is a word.
		const facts = extract("bash", { command: "cat > $(echo out).log <<'EOF'\nprose / with slashes\nEOF" }, CWD, CALL);
		expect(facts.paths).toEqual(["/repo/$(echo out).log"]);
	});
});

describe("path facts — what a rule still gets told", () => {
	it("reports the root for every spelling that reaches it", () => {
		expect(paths("find / -name x")).toContain("/");
		expect(paths("ls /")).toContain("/");
		expect(paths("du -sh /*")).toContain("/");
		expect(paths("cd / && find . -name x.js")).toContain("/");
		expect(paths("tar czf /tmp/a.tgz --exclude=node_modules -C / etc")).toContain("/");
	});

	it("reports home for every spelling that reaches it", () => {
		expect(paths("find ~ -name x")).toContain(HOME);
		expect(paths("grep -rl coding ~")).toContain(HOME);
		expect(paths("rg coding ~")).toContain(HOME);
		expect(paths("ls ~/ -a")).toContain(HOME);
		expect(paths("find $HOME -name x")).toContain(HOME);
		expect(paths(`cat "$HOME/.ssh/id_rsa"`)).toContain(`${HOME}/.ssh/id_rsa`);
	});

	it("reports the file a redirect writes, in either direction", () => {
		expect(paths("cat x > out.log")).toContain("/repo/out.log");
		expect(paths("cat x > 'out log.txt'")).toContain("/repo/out log.txt");
		expect(paths("wc -l < in.txt")).toContain("/repo/in.txt");
		expect(paths("cat a 2> err.log")).toContain("/repo/err.log");
	});

	it("keeps a descriptor dup and /dev/null nameing nothing", () => {
		expect(paths("make 2>&1")).toEqual([]);
		expect(paths("head notes.md > /dev/null 2>&1")).toEqual(["/repo/notes.md"]);
	});

	it("process substitution runs a command, so its files are facts", () => {
		const facts = extract("bash", { command: "diff <(sort a.txt) >(tee b.txt)" }, CWD, CALL);
		expect(facts.paths).toContain("/repo/a.txt");
		expect(facts.paths).toContain("/repo/b.txt");
	});

	it("does not call a URL or a remote file a path", () => {
		expect(paths("curl https://example.com/x -o /tmp/x")).toEqual(["/tmp/x"]);
		expect(paths("scp a.txt bob@example.com:/tmp/a.txt")).toEqual(["/repo/a.txt"]);
	});

	it("still reads a path parameter of any other tool as a path", () => {
		expect(extract("read", { path: "~/notes.md" }, CWD, CALL).paths).toEqual([`${HOME}/notes.md`]);
		expect(extract("write", { path: "~" }, CWD, CALL).paths).toEqual([HOME]);
		expect(extract("mcp__fs__write_file", { file_path: "/tmp/x" }, CWD, CALL).paths).toContain("/tmp/x");
	});
});
