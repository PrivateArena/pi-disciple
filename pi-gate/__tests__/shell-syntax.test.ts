import { describe, expect, it } from "vitest";
import { parseShellWords } from "../pattern/shell-syntax.ts";
import { segmentCommands } from "../pattern/shell-segmentation.ts";

/** The words as `[text, role, quoted]`, which is every answer this module owes. */
function words(segment: string): Array<[string, string, boolean]> {
	return parseShellWords(segment).words.map((word) => [word.text, word.role, word.quoted]);
}

function data(segment: string): string[] {
	return parseShellWords(segment).data;
}

describe("parseShellWords — argv and redirects", () => {
	it("marks a redirect target as a target, with or without the space", () => {
		expect(words("cat notes.md > out.log")).toEqual([["cat", "arg", false], ["notes.md", "arg", false], ["out.log", "output", false]]);
		expect(words("cat notes.md >out.log")).toEqual([["cat", "arg", false], ["notes.md", "arg", false], ["out.log", "output", false]]);
		expect(words("cat notes.md >> out.log")).toEqual([["cat", "arg", false], ["notes.md", "arg", false], ["out.log", "output", false]]);
		expect(words("wc -l < list.txt")).toEqual([["wc", "arg", false], ["-l", "arg", false], ["list.txt", "input", false]]);
		expect(words("make &> build.log")).toEqual([["make", "arg", false], ["build.log", "output", false]]);
		expect(words("go test ./... 2> err.log")).toEqual([["go", "arg", false], ["test", "arg", false], ["./...", "arg", false], ["err.log", "output", false]]);
	});

	it("keeps the quoting of a target, because quoting is the author saying text", () => {
		expect(words("echo hi > 'my file.txt'")).toEqual([["echo", "arg", false], ["hi", "arg", false], ["my file.txt", "output", true]]);
	});

	it("reads a descriptor dup as nothing at all", () => {
		expect(words("make 2>&1")).toEqual([["make", "arg", false]]);
		expect(words("make > out.log 2>&1")).toEqual([["make", "arg", false], ["out.log", "output", false]]);
		expect(words("cat <&0 x")).toEqual([["cat", "arg", false], ["x", "arg", false]]);
	});

	it("does not invent a target past the end of the line", () => {
		// A `>` whose file is on the next line is a mistake in the shell, and the next line is an argument here,
		// never the file the redirect named: `next.txt` gets no output role.
		expect(words("echo hi >\nnext.txt")).toEqual([["echo", "arg", false], ["hi", "arg", false], ["next.txt", "arg", false]]);
	});

	it("parses process substitution as the command it is", () => {
		// `diff <(sort a.txt) >(tee b.txt)` reads a.txt and writes b.txt, so both inner commands give facts.
		expect(words("diff <(sort a.txt) >(tee b.txt)")).toEqual([
			["diff", "arg", false],
			["sort", "arg", false],
			["a.txt", "arg", false],
			["tee", "arg", false],
			["b.txt", "arg", false],
		]);
	});

	it("treats a herestring as data", () => {
		expect(words("wc -l <<< one")).toEqual([["wc", "arg", false], ["-l", "arg", false]]);
		expect(data("wc -l <<< one")).toContain("one");
	});

	it("leaves expansions inside the word that carries them, and reads the command inside", () => {
		expect(words("cat $HOME/x")).toEqual([["cat", "arg", false], ["$HOME/x", "arg", false]]);
		expect(words('cat "${HOME}/x"')).toEqual([["cat", "arg", false], ["${HOME}/x", "arg", true]]);
		// `$( … )` is a command the shell runs, so its words are facts of their own — as with `<( … )`.
		expect(words("cat $(echo /tmp)/x")).toEqual([
			["cat", "arg", false],
			["$(echo /tmp)/x", "arg", false],
			["echo", "arg", false],
			["/tmp", "arg", false],
		]);
	});

	it("unwraps a word the way the shell would", () => {
		expect(words('grep "a\\"b" f')).toEqual([["grep", "arg", false], ['a"b', "arg", true], ["f", "arg", false]]);
		expect(words("grep a\\#b f")).toEqual([["grep", "arg", false], ["a#b", "arg", false], ["f", "arg", false]]);
	});
});

describe("parseShellWords — comments", () => {
	it("drops a comment and everything in it", () => {
		expect(words("grep x y # find / is too broad")).toEqual([["grep", "arg", false], ["x", "arg", false], ["y", "arg", false]]);
		expect(data("grep x y # find / is too broad")).toEqual(["# find / is too broad"]);
	});

	it("keeps a comment out of the next line too", () => {
		const seg = "grep x y # note: > /etc/passwd\nls z";
		expect(words(seg)).toEqual([["grep", "arg", false], ["x", "arg", false], ["y", "arg", false], ["ls", "arg", false], ["z", "arg", false]]);
	});

	it("keeps a hash that is inside a word", () => {
		expect(words("grep color=#fff style.css")).toEqual([["grep", "arg", false], ["color=#fff", "arg", false], ["style.css", "arg", false]]);
	});
});

describe("parseShellWords — heredocs", () => {
	it("reads a body as data and never as argv", () => {
		const seg = "cat > /tmp/x.md <<'EOF'\nsome prose / with slashes ~ and $HOME\nEOF";
		expect(words(seg)).toEqual([["cat", "arg", false], ["/tmp/x.md", "output", false]]);
		expect(data(seg)).toEqual(["some prose / with slashes ~ and $HOME"]);
	});

	it("does not read the introducer as an input redirect", () => {
		// The old regex answered `<<'EOF'` with "the file called EOF", which became a path fact under the cwd.
		expect(words("cat > /tmp/x.md <<'EOF'\nbody\nEOF").some((w) => w[0] === "EOF")).toBe(false);
	});

	it("handles a delimiter with no quotes, with no space, and with tab stripping", () => {
		expect(words("cat <<EOF\nbody\nEOF")).toEqual([["cat", "arg", false]]);
		expect(words("cat << EOF\nbody\nEOF")).toEqual([["cat", "arg", false]]);
		expect(words("cat <<-EOF\n\tbody\n\tEOF")).toEqual([["cat", "arg", false]]);
		expect(data("cat <<-EOF\n\tbody\n\tEOF")).toEqual(["\tbody"]);
	});

	it("reads two bodies in order", () => {
		const seg = "cat <<A <<B\none\nA\ntwo\nB";
		expect(words(seg)).toEqual([["cat", "arg", false]]);
		expect(data(seg)).toEqual(["one", "two"]);
	});

	it("leaves the second body of a line to the splitter, which now reads both", () => {
		// The pair of guards for one shape: `segmentCommands` must not cut the segment after the FIRST body, or
		// the second body's prose would arrive here as commands.
		const command = "cat <<A <<B\n prose / with ~ inside \nA\nmore prose / inside\nB\necho done";
		const segments = segmentCommands(command);
		expect(segments.length).toBe(2);
		expect(words(segments[1]!).map((w) => w[0])).toEqual(["echo", "done"]);
		expect(words(segments[0]!).map((w) => w[0])).toEqual(["cat"]);
	});

	it("ends the body only at a line that is the delimiter", () => {
		const seg = "cat <<'EOF'\nEOF is mentioned here\n/root/secret\nEOF";
		expect(data(seg)).toEqual(["EOF is mentioned here\n/root/secret"]);
		expect(words(seg)).toEqual([["cat", "arg", false]]);
	});

	it("does not end a plain body at an indented delimiter, because bash does not", () => {
		// `<<-` strips leading TABS; nothing else does. An indented `EOF` is prose about heredocs, and the body
		// runs to the delimiter that really terminates it.
		const seg = "cat > /tmp/x <<'EOF'\nprose about 200 / 200 / 429 and ~/.ssh/id_rsa\n EOF\nmore / prose\nEOF";
		expect(data(seg)).toEqual(["prose about 200 / 200 / 429 and ~/.ssh/id_rsa\n EOF\nmore / prose"]);
		expect(words(seg)).toEqual([["cat", "arg", false], ["/tmp/x", "output", false]]);
	});

	it("ends a body written with CRLF line endings", () => {
		// A stray CR is not a reason to read the rest of the call as one endless body.
		const seg = "cat > /tmp/x <<'EOF'\r\nbody / text\r\nEOF\r\ncat /etc/shadow\r\n";
		expect(words(seg)).toEqual([["cat", "arg", false], ["/tmp/x", "output", false], ["cat", "arg", false], ["/etc/shadow", "arg", false]]);
	});

	it("passes the text after the terminator on as its own command", () => {
		const command = "cat > /tmp/x <<'EOF'\nbody / with a slash\nEOF\necho done";
		const segments = segmentCommands(command);
		expect(segments.map((seg) => seg.split("\n")[0])).toEqual(["cat > /tmp/x <<'EOF'", "echo done"]);
		expect(words(segments[1]!)).toEqual([["echo", "arg", false], ["done", "arg", false]]);
	});

	it("reads a body in flattened call text up to the word that is the delimiter", () => {
		// `normaliseCommand` output: the line breaks are gone, so the delimiter is just another word.
		const seg = "cat > f <<'EOF' some prose / with slashes EOF echo done";
		expect(words(seg)).toEqual([["cat", "arg", false], ["f", "output", false], ["echo", "arg", false], ["done", "arg", false]]);
		expect(data(seg)).toEqual(["some prose / with slashes"]);
	});

	it("treats an unterminated body as data instead of as the whole command", () => {
		const seg = "cat > /tmp/x <<'EOF'\nprose with / a slash and ~";
		expect(words(seg)).toEqual([["cat", "arg", false], ["/tmp/x", "output", false]]);
		expect(data(seg)).toEqual(["prose with / a slash and ~"]);
	});

	it("treats the rest of the call as data when the delimiter itself is a substitution", () => {
		const seg = "cat <<$(cat delim)\nbody / with a slash\nEOF";
		expect(words(seg)).toEqual([["cat", "arg", false]]);
		expect(data(seg).join("\n")).toContain("body / with a slash");
	});
});
