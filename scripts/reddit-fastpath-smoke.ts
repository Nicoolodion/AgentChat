/**
 * Ad-hoc smoke test for the Reddit fast path (not part of the CI suite):
 * 1. runs the EXACT python payload embedded in fetchRedditThreadViaArchive
 *    (extracted from orchestrator.ts by the caller via env REDDIT_POST_ID),
 * 2. feeds its JSON through the real formatRedditThreadMarkdown and prints
 *    the first lines so a human can eyeball the output.
 * Usage: npx tsx scripts/reddit-fastpath-smoke.ts [postId]
 */
import { execSync } from "node:child_process";
import { writeFileSync, readFileSync } from "node:fs";
import { formatRedditThreadMarkdown, type RedditArchivePost, type RedditArchiveComment } from "../src/lib/agent/web-tools";

const postId = process.argv[2] ?? "1w4x2qm";

const py = `
import json, urllib.request, urllib.parse, gzip

base = "https://arctic-shift.photon-reddit.com"
headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36", "Accept": "application/json"}
out = {"ok": False, "post": None, "comments": [], "error": None}

def _archive_get(path):
    req = urllib.request.Request(base + path, headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=15) as resp:
        raw = resp.read()
        if resp.headers.get("Content-Encoding") == "gzip":
            try: raw = gzip.decompress(raw)
            except Exception: pass
    return json.loads(raw.decode("utf-8", errors="replace"))

try:
    posts = (_archive_get("/api/posts/ids?ids=" + urllib.parse.quote(${JSON.stringify("«ID»")})) or {}).get("data") or []
    if not posts:
        out["error"] = "post not found in Reddit archive"
    else:
        out["post"] = posts[0]
        comments, seen, after, capped = [], set(), None, False
        for _page in range(5):
            q = "/api/comments/search?link_id=" + urllib.parse.quote(${JSON.stringify("«ID»")}) + "&limit=100&sort=asc"
            if after is not None:
                q += "&after=" + str(int(after))
            batch = (_archive_get(q) or {}).get("data") or []
            fresh, last_ts = 0, after
            for c in batch:
                cid = c.get("id")
                if not cid or cid in seen:
                    continue
                seen.add(cid)
                body = c.get("body")
                if isinstance(body, str) and len(body) > 2400:
                    c["body"] = body[:2400] + " ..."
                comments.append(c)
                fresh += 1
                ts = c.get("created_utc")
                if isinstance(ts, (int, float)) and (last_ts is None or ts > last_ts):
                    last_ts = ts
                if len(comments) >= 500:
                    capped = True
                    break
            if capped or not batch or fresh == 0 or last_ts is None or last_ts == after:
                break
            after = last_ts
        out["comments"] = comments
        out["ok"] = True
except Exception as e:
    out["error"] = f"archive fetch failed: {e}"
print(json.dumps(out))
`.replaceAll("«ID»", postId);

const tmp = "temp/reddit_smoke_payload.py";
const outJson = "temp/reddit_smoke_result.json";
writeFileSync(tmp, py);
const stdout = execSync(`python "${tmp}"`, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
writeFileSync(outJson, stdout.trim().split("\n").filter(Boolean).pop() ?? "");

const parsed = JSON.parse(readFileSync(outJson, "utf8")) as {
  ok: boolean; post: RedditArchivePost; comments: RedditArchiveComment[]; error?: string;
};
if (!parsed.ok) {
  console.error("ARCHIVE FETCH FAILED:", parsed.error);
  process.exit(1);
}
const md = formatRedditThreadMarkdown(parsed.post, parsed.comments);
console.log(`post: ${parsed.post.title}`);
console.log(`comments fetched: ${parsed.comments.length} (reported ${parsed.post.num_comments})`);
console.log(`markdown: ${md.length} chars, ${md.split("\n").length} lines`);
console.log("---- first 40 lines ----");
console.log(md.split("\n").slice(0, 40).join("\n"));
