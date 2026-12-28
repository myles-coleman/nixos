#!/usr/bin/env python3
"""board.py — keep an Obsidian Kanban board in the artifacts vault in step with SDD task lists.

The board is a plain markdown file (``<vault>/<repo>/docs/board.md``) in the format the
Obsidian Kanban plugin reads: ``## Lane`` headings holding ``- [ ] card`` items. One card
per SDD *parent task* (``### [ ] N.0 Title`` in ``NN-tasks-<feature>.md``), identified by
``NN-N.0``. Lanes: Backlog -> Ready -> Doing -> Done.

Subcommands (run from inside the code repo so the vault path resolves):

  sync                  add cards for new parent tasks, finish cards whose task is [x],
                        promote Backlog -> Ready when every dep is Done (idempotent)
  add TITLE [--kind K] [--deps IDS] [--note TEXT]
                        an ad-hoc card (``ad-N``) for a bug or small task that has no spec;
                        --note also writes docs/backlog/ad-N-<slug>.md and links it
  next                  list Ready cards, grouped by spec, flagging specs with active work
  claim ID [--as SLUG]  Ready -> Doing and tag the card #by/<slug>
  release ID            Doing -> Ready and drop the #by/ tag
  done ID               Doing -> Done (mark [x])
  show                  print every lane

Every mutating subcommand commits through ``vault-write`` (PARALLEL_AGENTS=1, own-paths)
unless ``--no-commit`` is given, so concurrent claims from different worktrees either
merge cleanly or fail closed instead of double-booking a card.

Standard library only.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import os
import re
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

LANES = ["Backlog", "Ready", "Doing", "Done"]
COMPLETE_LANE = "Done"
BOARD_REL = Path("docs") / "board.md"
SPECS_REL = Path("docs") / "specs"
BACKLOG_REL = Path("docs") / "backlog"
AD_HOC_SPEC = "ad"  # the pseudo-spec ad-hoc cards belong to
KINDS = ("bug", "task", "idea", "chore")

AI_SKILLS_BIN = Path(__file__).resolve().parents[3] / "bin"
VAULT_PATH_BIN = AI_SKILLS_BIN / "vault-path"
VAULT_WRITE_BIN = AI_SKILLS_BIN / "vault-write"

CARD_ID_RE = re.compile(r"^(\d{2})-(\d+)\.0$")
AD_ID_RE = re.compile(r"^ad-(\d+)$")
ANY_ID_RE = re.compile(r"^(?:\d{2}-\d+\.0|ad-\d+)$")
PARENT_TASK_RE = re.compile(r"^### \[( |~|x)\] (\d+)\.0 (.+?)\s*$")
DEPENDS_RE = re.compile(r"^\*{0,2}Depends on:?\*{0,2}\s*(.+?)\s*$", re.IGNORECASE)
TASKS_FILE_RE = re.compile(r"^(\d{2})-tasks-(.+)\.md$")
LANE_RE = re.compile(r"^## (.+?)(?:\s*\((\d+)\))?\s*$")
CARD_RE = re.compile(r"^- \[( |x)\] (.*)$")

# Card line grammar (one line, order fixed so the plugin and humans read the same thing):
#   - [ ] 06-4.0 · Title text [[06-tasks-wall-photo-routes]] deps: 06-3.0 #spec/06 #by/slug
#   - [ ] ad-3 · Fix HEIC upload 500 [[ad-3-fix-heic-upload-500]] #kind/bug
CARD_BODY_RE = re.compile(
    r"^(?P<id>\d{2}-\d+\.0|ad-\d+) · (?P<title>.*?)"
    r"(?: \[\[(?P<link>[^\]]+)\]\])?"
    r"(?: deps: (?P<deps>[^#]+?))?"
    r"(?P<tags>(?: #[\w/.-]+)*)\s*$"
)


class BoardError(Exception):
    pass


# --- task lists -------------------------------------------------------------


@dataclass
class ParentTask:
    card_id: str
    spec: str
    number: int
    title: str
    state: str  # " ", "~", "x"
    link: str  # tasks-file stem, used as the wikilink target
    depends: list[str] | None  # explicit deps from the tasks file, None if unstated


def parse_tasks_file(path: Path) -> list[ParentTask]:
    m = TASKS_FILE_RE.match(path.name)
    if not m:
        return []
    spec = m.group(1)
    tasks: list[ParentTask] = []
    current: ParentTask | None = None
    for line in path.read_text(encoding="utf-8").splitlines():
        pm = PARENT_TASK_RE.match(line)
        if pm:
            number = int(pm.group(2))
            current = ParentTask(
                card_id=f"{spec}-{number}.0",
                spec=spec,
                number=number,
                title=pm.group(3).strip(),
                state=pm.group(1),
                link=path.stem,
                depends=None,
            )
            tasks.append(current)
            continue
        if current is None:
            continue
        if line.startswith("### ") or line.startswith("## "):
            current = None
            continue
        dm = DEPENDS_RE.match(line.strip())
        if dm and current.depends is None:
            raw = dm.group(1).strip().rstrip(".")
            if raw.lower() in {"none", "-", "nothing"}:
                current.depends = []
            else:
                current.depends = [normalize_dep(spec, d) for d in re.split(r"[,\s]+", raw) if d]
    return tasks


def normalize_dep(spec: str, dep: str) -> str:
    dep = dep.strip().strip("`")
    if CARD_ID_RE.match(dep):
        return dep
    m = re.match(r"^(\d+)\.0$", dep)
    if m:
        return f"{spec}-{m.group(1)}.0"
    raise BoardError(f"unparseable dependency {dep!r} in spec {spec} (use N.0 or NN-N.0)")


def load_parent_tasks(specs_dir: Path) -> list[ParentTask]:
    tasks: list[ParentTask] = []
    for tasks_file in sorted(specs_dir.glob("*/*-tasks-*.md")):
        tasks.extend(parse_tasks_file(tasks_file))
    return tasks


# --- board --------------------------------------------------------------------


@dataclass
class Card:
    card_id: str
    title: str
    link: str | None
    deps: list[str]
    tags: list[str]
    checked: bool
    extra_lines: list[str] = field(default_factory=list)  # indented continuation lines

    @property
    def claimed_by(self) -> str | None:
        for t in self.tags:
            if t.startswith("#by/"):
                return t[len("#by/") :]
        return None

    @property
    def spec(self) -> str:
        return self.card_id.split("-", 1)[0]  # "06" for spec cards, "ad" for ad-hoc ones

    @property
    def is_ad_hoc(self) -> bool:
        return self.spec == AD_HOC_SPEC

    def render(self) -> str:
        box = "x" if self.checked else " "
        parts = [f"- [{box}] {self.card_id} · {self.title}"]
        if self.link:
            parts.append(f"[[{self.link}]]")
        if self.deps:
            parts.append("deps: " + ", ".join(self.deps))
        if self.tags:
            parts.append(" ".join(self.tags))
        lines = [" ".join(parts)]
        lines.extend(self.extra_lines)
        return "\n".join(lines)


@dataclass
class Board:
    lanes: dict[str, list[Card]]
    foreign: dict[str, list[str]]  # raw card lines we do not manage, per lane

    def find(self, card_id: str) -> tuple[str, Card] | None:
        for lane, cards in self.lanes.items():
            for c in cards:
                if c.card_id == card_id:
                    return lane, c
        return None

    def move(self, card: Card, src: str, dst: str) -> None:
        self.lanes[src].remove(card)
        self.lanes[dst].append(card)

    def done_ids(self) -> set[str]:
        return {c.card_id for c in self.lanes[COMPLETE_LANE]}

    def render(self) -> str:
        out = ["---", "", "kanban-plugin: board", "", "---", ""]
        for lane in LANES:
            out.append(f"## {lane}")
            out.append("")
            if lane == COMPLETE_LANE:
                out.append("**Complete**")
                out.append("")
            for c in sorted(self.lanes[lane], key=sort_key):
                out.append(c.render())
            for raw in self.foreign.get(lane, []):
                out.append(raw)
            out.extend(["", "", ""])
        out.append("%% kanban:settings")
        out.append("```")
        out.append('{"kanban-plugin":"board"}')
        out.append("```")
        out.append("%%")
        out.append("")
        return "\n".join(out)


def sort_key(card: Card) -> tuple[str, int]:
    m = CARD_ID_RE.match(card.card_id)
    if m:
        return (m.group(1), int(m.group(2)))
    a = AD_ID_RE.match(card.card_id)
    if a:
        return (AD_HOC_SPEC, int(a.group(1)))  # letters sort after the two-digit specs
    return (card.card_id, 0)


def empty_board() -> Board:
    return Board(lanes={lane: [] for lane in LANES}, foreign={lane: [] for lane in LANES})


def parse_card(body: str, checked: bool) -> Card | None:
    m = CARD_BODY_RE.match(body)
    if not m:
        return None
    deps = [d.strip() for d in (m.group("deps") or "").split(",") if d.strip()]
    tags = (m.group("tags") or "").split()
    return Card(
        card_id=m.group("id"),
        title=m.group("title").strip(),
        link=m.group("link"),
        deps=deps,
        tags=tags,
        checked=checked,
    )


def parse_board(text: str) -> Board:
    board = empty_board()
    lane: str | None = None
    last: Card | None = None
    in_settings = False
    for line in text.splitlines():
        if line.startswith("%% kanban:settings"):
            in_settings = True
        if in_settings:
            continue
        lm = LANE_RE.match(line)
        if lm:
            title = lm.group(1).strip()
            if title == "Archive":
                lane = None  # archived cards are the plugin's business, not ours
            elif title not in LANES:
                raise BoardError(
                    f"unknown lane {title!r}; this board only understands {', '.join(LANES)}"
                )
            else:
                lane = title
            last = None
            continue
        if lane is None:
            continue
        cm = CARD_RE.match(line)
        if cm:
            card = parse_card(cm.group(2), cm.group(1) == "x")
            if card is None:
                board.foreign[lane].append(line)
                last = None
            else:
                if board.find(card.card_id):
                    raise BoardError(f"card {card.card_id} appears twice on the board")
                board.lanes[lane].append(card)
                last = card
            continue
        if last is not None and line.startswith(("  ", "\t")) and line.strip():
            last.extra_lines.append(line)
    return board


# --- sync ---------------------------------------------------------------------


def default_dep(task: ParentTask, tasks: list[ParentTask]) -> list[str]:
    """Without an explicit line, parent task N follows N-1 of the same spec."""
    earlier = [t for t in tasks if t.spec == task.spec and t.number < task.number]
    if not earlier:
        return []
    prev = max(earlier, key=lambda t: t.number)
    return [prev.card_id]


def sync(board: Board, tasks: list[ParentTask]) -> list[str]:
    log: list[str] = []

    for task in tasks:
        found = board.find(task.card_id)
        if found is None:
            deps = task.depends if task.depends is not None else default_dep(task, tasks)
            lane = COMPLETE_LANE if task.state == "x" else "Backlog"
            card = Card(
                card_id=task.card_id,
                title=task.title,
                link=task.link,
                deps=deps,
                tags=[f"#spec/{task.spec}"],
                checked=task.state == "x",
            )
            board.lanes[lane].append(card)
            log.append(f"add  {task.card_id} -> {lane}")
            if task.state == "~":
                log.append(
                    f"WARN {task.card_id} is [~] in the tasks file but unclaimed on the board; "
                    f"run `board.py claim {task.card_id}`"
                )
            continue

        lane, card = found
        if card.title != task.title:
            log.append(f"retitle {task.card_id}")
            card.title = task.title
        if task.depends is not None and card.deps != task.depends:
            log.append(f"redeps {task.card_id}: {card.deps} -> {task.depends}")
            card.deps = list(task.depends)
        if task.state == "x" and lane != COMPLETE_LANE:
            board.move(card, lane, COMPLETE_LANE)
            card.checked = True
            log.append(f"done {task.card_id} ({lane} -> {COMPLETE_LANE})")
        elif task.state == "~" and lane in {"Backlog", "Ready"}:
            log.append(
                f"WARN {task.card_id} is [~] in the tasks file but unclaimed on the board "
                f"(in {lane}); run `board.py claim {task.card_id}`"
            )

    done = board.done_ids()
    known = {t.card_id for t in tasks} | {c.card_id for lane in LANES for c in board.lanes[lane]}
    for card in list(board.lanes["Backlog"]):
        unknown = [d for d in card.deps if d not in known]
        if unknown:
            log.append(f"WARN {card.card_id} depends on unknown card(s): {', '.join(unknown)}")
        if all(d in done for d in card.deps):
            board.move(card, "Backlog", "Ready")
            log.append(f"ready {card.card_id}")
    for card in list(board.lanes["Ready"]):
        if not all(d in done for d in card.deps):
            board.move(card, "Ready", "Backlog")
            log.append(f"block {card.card_id} (dep no longer done)")
    return log


# --- claim / release / done -----------------------------------------------------


def claim(board: Board, card_id: str, slug: str) -> list[str]:
    found = board.find(card_id)
    if found is None:
        raise BoardError(f"no card {card_id}; run `board.py sync` first")
    lane, card = found
    if lane != "Ready":
        who = f" (claimed by {card.claimed_by})" if card.claimed_by else ""
        raise BoardError(f"{card_id} is in {lane}{who}, not Ready; only Ready cards can be claimed")
    if card.claimed_by:
        raise BoardError(f"{card_id} already carries #by/{card.claimed_by}")
    board.move(card, "Ready", "Doing")
    card.tags.append(f"#by/{slug}")
    log = [f"claim {card_id} -> Doing #by/{slug}"]
    siblings = [c for c in board.lanes["Doing"] if c.spec == card.spec and c is not card]
    if siblings and not card.is_ad_hoc:  # ad-hoc cards carry no shared-files assumption
        log.append(
            f"WARN spec {card.spec} already has work in Doing "
            f"({', '.join(c.card_id for c in siblings)}); parent tasks of one spec usually "
            "touch the same files — expect merge work"
        )
    return log


def release(board: Board, card_id: str) -> list[str]:
    found = board.find(card_id)
    if found is None:
        raise BoardError(f"no card {card_id}")
    lane, card = found
    if lane != "Doing":
        raise BoardError(f"{card_id} is in {lane}, not Doing")
    card.tags = [t for t in card.tags if not t.startswith("#by/")]
    board.move(card, "Doing", "Ready")
    return [f"release {card_id} -> Ready"]


def finish(board: Board, card_id: str) -> list[str]:
    found = board.find(card_id)
    if found is None:
        raise BoardError(f"no card {card_id}")
    lane, card = found
    if lane == COMPLETE_LANE:
        return [f"{card_id} already Done"]
    if lane != "Doing":
        raise BoardError(f"{card_id} is in {lane}, not Doing; claim it before finishing it")
    board.move(card, lane, COMPLETE_LANE)
    card.checked = True
    return [f"done {card_id}"]


# --- ad-hoc cards -----------------------------------------------------------------


def slugify(text: str, limit: int = 48) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return s[:limit].rstrip("-") or "card"


def next_ad_hoc_id(board: Board) -> str:
    used = [int(m.group(1)) for lane in LANES for c in board.lanes[lane] if (m := AD_ID_RE.match(c.card_id))]
    return f"ad-{max(used, default=0) + 1}"


def add_ad_hoc(board: Board, title: str, kind: str, deps: list[str], link: str | None) -> tuple[Card, list[str]]:
    """Create an ``ad-N`` card. No deps -> Ready now; deps -> Backlog until they are Done."""
    title = " ".join(title.split())
    if not title:
        raise BoardError("a card needs a title")
    if "·" in title or "[[" in title or "#" in title:
        raise BoardError("the title may not contain '·', '[[' or '#'; put detail in --note")
    if kind not in KINDS:
        raise BoardError(f"kind must be one of {', '.join(KINDS)}")
    for d in deps:
        if not ANY_ID_RE.match(d):
            raise BoardError(f"dep {d!r} must be a card id like 06-4.0 or ad-2")
        if board.find(d) is None:
            raise BoardError(f"dep {d} is not on the board")
    card = Card(
        card_id=next_ad_hoc_id(board),
        title=title,
        link=link,
        deps=list(deps),
        tags=[f"#kind/{kind}"],
        checked=False,
    )
    done = board.done_ids()
    lane = "Ready" if all(d in done for d in deps) else "Backlog"
    board.lanes[lane].append(card)
    return card, [f"add  {card.card_id} -> {lane}"]


def write_backlog_note(vault_repo: Path, card: Card, kind: str, body: str) -> Path:
    note_dir = vault_repo / BACKLOG_REL
    note_dir.mkdir(parents=True, exist_ok=True)
    path = note_dir / f"{card.link}.md"
    if path.exists():
        raise BoardError(f"{path} already exists")
    today = _dt.date.today().isoformat()
    text = (
        f"# {card.card_id} · {card.title}\n\n"
        f"- **Kind:** {kind}\n"
        f"- **Card:** `{card.card_id}` on [[board]]\n"
        f"- **Created:** {today}\n\n"
        f"## Notes\n\n{body.strip()}\n\n"
        f"## Done when\n\n- [ ] \n"
    )
    path.write_text(text, encoding="utf-8")
    return path


# --- reporting ----------------------------------------------------------------


def report_next(board: Board) -> str:
    active = {c.spec: c for c in board.lanes["Doing"]}
    lines = []
    ready = sorted(board.lanes["Ready"], key=sort_key)
    if not ready:
        lines.append("No Ready cards. Run `board.py sync`, or finish what is in Doing.")
    for card in ready:
        flag = ""
        if card.spec in active:
            a = active[card.spec]
            flag = f"   [spec {card.spec} active: {a.card_id} #by/{a.claimed_by or '?'}]"
        lines.append(f"{card.card_id}  {card.title}{flag}")
    if board.lanes["Doing"]:
        lines.append("")
        lines.append("Doing:")
        for card in sorted(board.lanes["Doing"], key=sort_key):
            lines.append(f"  {card.card_id}  {card.title}  #by/{card.claimed_by or '?'}")
    return "\n".join(lines)


def report_show(board: Board) -> str:
    lines = []
    for lane in LANES:
        cards = sorted(board.lanes[lane], key=sort_key)
        lines.append(f"{lane} ({len(cards)})")
        for c in cards:
            extra = f"  deps: {', '.join(c.deps)}" if c.deps else ""
            by = f"  #by/{c.claimed_by}" if c.claimed_by else ""
            lines.append(f"  {c.card_id}  {c.title}{extra}{by}")
    return "\n".join(lines)


# --- environment ----------------------------------------------------------------


def resolve_vault_repo(override: str | None) -> Path:
    if override:
        return Path(override).expanduser().resolve()
    try:
        out = subprocess.run(
            [str(VAULT_PATH_BIN)], capture_output=True, text=True, check=True
        ).stdout.strip()
    except (OSError, subprocess.CalledProcessError) as e:
        raise BoardError(
            f"could not resolve the vault path via {VAULT_PATH_BIN} (run from inside a code repo "
            f"with an origin remote, or pass --vault-repo): {e}"
        ) from e
    return Path(out)


def git_out(args: list[str]) -> str:
    try:
        return subprocess.run(["git", *args], capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return ""


def default_slug() -> str:
    """Same rule vault-write uses for its Artifacts-Worktree trailer: a linked worktree's
    directory name; otherwise the branch name."""
    gitdir = git_out(["rev-parse", "--git-dir"])
    common = git_out(["rev-parse", "--git-common-dir"])
    top = git_out(["rev-parse", "--show-toplevel"])
    if gitdir and common and gitdir != common and top:
        return Path(top).name
    branch = git_out(["rev-parse", "--abbrev-ref", "HEAD"])
    if branch and branch != "HEAD":
        return branch.replace("/", "-")
    raise BoardError("could not derive a slug from the worktree or branch; pass --as <slug>")


def vault_commit(vault_repo: Path, message: str, extra_paths: list[Path] | None = None) -> None:
    vault_root = Path(git_out(["-C", str(vault_repo), "rev-parse", "--show-toplevel"]) or vault_repo.parent)
    paths: list[str] = []
    for p in [vault_repo / BOARD_REL, *(extra_paths or [])]:
        paths += ["--paths", str(p.resolve().relative_to(vault_root.resolve()))]
    env = dict(os.environ, PARALLEL_AGENTS="1")
    for args in (["begin"], ["commit", "--message", message, *paths]):
        r = subprocess.run([str(VAULT_WRITE_BIN), *args], env=env, capture_output=True, text=True)
        if r.returncode != 0:
            subprocess.run([str(VAULT_WRITE_BIN), "abort"], env=env, capture_output=True, text=True)
            raise BoardError(
                f"vault-write {args[0]} failed (the board file is still edited locally):\n{r.stderr.strip()}"
            )


# --- main ------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--vault-repo", help="override the vault repo dir (default: ~/ai-skills/bin/vault-path)")
    p.add_argument("--no-commit", action="store_true", help="edit the board file but do not commit via vault-write")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("sync")
    sub.add_parser("next")
    sub.add_parser("show")
    a = sub.add_parser("add", help="ad-hoc card for a bug or small task with no spec")
    a.add_argument("title")
    a.add_argument("--kind", default="task", choices=KINDS)
    a.add_argument("--deps", default="", help="comma-separated card ids that must be Done first")
    a.add_argument("--note", help="detail text; written to docs/backlog/ad-N-<slug>.md and linked from the card")
    c = sub.add_parser("claim")
    c.add_argument("card_id")
    c.add_argument("--as", dest="slug", help="claimant slug (default: worktree dir or branch)")
    for name in ("release", "done"):
        sub.add_parser(name).add_argument("card_id")
    args = p.parse_args(argv)

    try:
        vault_repo = resolve_vault_repo(args.vault_repo)
        board_path = vault_repo / BOARD_REL
        board = parse_board(board_path.read_text(encoding="utf-8")) if board_path.exists() else empty_board()

        if args.cmd == "show":
            print(report_show(board))
            return 0
        if args.cmd == "next":
            print(report_next(board))
            return 0

        extra_paths: list[Path] = []
        if args.cmd == "sync":
            tasks = load_parent_tasks(vault_repo / SPECS_REL)
            if not tasks:
                raise BoardError(f"no *-tasks-*.md files under {vault_repo / SPECS_REL}")
            log = sync(board, tasks)
            message = "docs(board): sync cards with task lists"
        elif args.cmd == "add":
            deps = [d.strip() for d in args.deps.split(",") if d.strip()]
            link = f"{next_ad_hoc_id(board)}-{slugify(args.title)}" if args.note else None
            card, log = add_ad_hoc(board, args.title, args.kind, deps, link)
            if args.note:
                extra_paths.append(write_backlog_note(vault_repo, card, args.kind, args.note))
                log.append(f"note {extra_paths[-1]}")
            message = f"docs(board): add {card.card_id} ({args.kind}) {card.title}"
        elif args.cmd == "claim":
            slug = args.slug or default_slug()
            if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", slug):
                raise BoardError(f"slug {slug!r} must be [A-Za-z0-9._-] so it works as a tag")
            log = claim(board, args.card_id, slug)
            message = f"docs(board): claim {args.card_id} ({slug})"
        elif args.cmd == "release":
            log = release(board, args.card_id)
            message = f"docs(board): release {args.card_id}"
        else:
            log = finish(board, args.card_id)
            message = f"docs(board): done {args.card_id}"

        before = board_path.read_text(encoding="utf-8") if board_path.exists() else None
        rendered = board.render()
        for line in log:
            print(line)
        if rendered == before:
            print("board unchanged")
            return 0
        board_path.parent.mkdir(parents=True, exist_ok=True)
        board_path.write_text(rendered, encoding="utf-8")
        print(f"wrote {board_path}")
        if not args.no_commit:
            vault_commit(vault_repo, message, extra_paths)
            print("committed via vault-write")
        return 0
    except BoardError as e:
        print(f"board.py: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
