"""Living branch ledger for docs/consolidation/LEDGER.md.

Computes, for every remote branch: exact head, open PR(s), ancestry vs main and vs the integration candidate,
patch equivalence (`git cherry`) and the files whose blob differs from the candidate. Dispositions are recorded in
DISPOSITIONS below (evidence-backed, edited by hand) and emitted next to the computed facts.

Usage: python3 scripts/consolidation/branch-ledger.py <candidate-ref> <out.json> [out.md]
Requires a full (unshallowed) fetch of every origin branch. Read-only: never pushes, tags or deletes.
"""
from collections import Counter
import json
import os
from pathlib import Path
import secrets
import stat
import subprocess
import sys

M0 = 'claude/loving-einstein-xgzvdy-m0-'
PRS = {
    133: ('nodata/epic-goldberg-sg8n96', 'nodata/affectionate-ritchie-xq4bon'),
    132: ('nodata/affectionate-ritchie-xq4bon', 'main'),
    131: ('chatgpt/zero-codex/docs-collaboration-20261117', 'main'),
    129: ('chatgpt/zero-codex/docs-python-baseline-20261116', 'main'),
    128: ('claude/confident-fermi-g6wjp3', 'integration/p2p-consolidated-20261109'),
    127: ('codex/review-consolidate-20261116', 'claude/confident-fermi-g6wjp3'),
    102: ('parallel/cli-argument-regression-20261113', 'chatgpt/zero-codex/g12-recovery-cli-file-identity-20261111'),
    100: ('parallel/localization-blank-warning-20261113', M0 + 's05-web-locale-leaf'),
    93: ('chatgpt/zero-codex/d9-restored-race-20261111', 'chatgpt/zero-codex/d9-restored-account-isolation-20261111'),
    92: ('chatgpt/zero-codex/d9-restored-account-isolation-20261111', 'chatgpt/zero-codex/d9-restored-cross-network-nonce-20261111'),
    91: ('chatgpt/zero-codex/d9-restored-cross-network-nonce-20261111', 'chatgpt/zero-codex/d9-restored-casefold-20261110'),
    84: ('claude/p2p-offramp-evm-escrow-vc7stk', 'main'),
    81: ('claude/vibrant-cray-ny4gum', 'integration/p2p-consolidated-20261109'),
    75: ('chatgpt/zero-codex/d9-restored-casefold-20261110', 'chatgpt/zero-codex/d9-restored-hash-conflict-20261110'),
    74: ('chatgpt/zero-codex/d9-restored-hash-conflict-20261110', 'chatgpt/zero-codex/d9-restored-pending-20261110'),
    73: ('chatgpt/zero-codex/d9-restored-pending-20261110', 'chatgpt/zero-codex/d9-restored-prepared-20261110'),
    72: ('chatgpt/zero-codex/d9-restored-prepared-20261110', 'chatgpt/zero-codex/d9-restored-terminal-20261110'),
    71: ('chatgpt/zero-codex/d9-restored-terminal-20261110', 'chatgpt/zero-codex/d9-restore-regression-20261110'),
    70: ('chatgpt/zero-codex/d9-restore-regression-20261110', 'chatgpt/zero-codex/d9-marker-failure-20261110'),
    69: ('chatgpt/zero-codex/d9-marker-failure-20261110', 'integration/p2p-consolidated-20261109'),
    68: ('chatgpt/zero-codex/docs-wiki-20261110', 'main'),
    67: ('chatgpt/zero-codex/audit-evm-schema-20261110', 'main'),
    66: ('chatgpt/zero-codex/qualify-pr61-20261110', 'main'),
    65: ('claude/friendly-dijkstra-nsi310', 'main'),
    64: ('claude/p2p-offramp-prompt-lqcgno', 'main'),
    63: ('chatgpt/zero-codex-continuation-spec-20261109', 'main'),
    61: ('integration/p2p-consolidated-20261109', 'main'),
    60: ('gpt/p2p-beta-spec-20261109', 'codex/rq00-evidence-20261109'),
    57: ('codex/solana-payout-docs-20261109', 'claude/sleepy-fermat-4s6ocx'),
    56: ('claude/vibrant-cray-ny4gum', 'codex/core-continuation-20261104'),
    54: ('codex/core-continuation-20261104', 'main'),
    53: ('codex/foundation-gates-20261104', 'main'),
    50: ('claude/sleepy-fermat-4s6ocx', 'main'),
    48: (M0 + 's12-evidence', M0 + 's11-governance-ci'),
    47: (M0 + 's11-governance-ci', M0 + 's10-optional-packages'),
    46: (M0 + 's10-optional-packages', M0 + 's09-intake'),
    45: (M0 + 's09-intake', M0 + 's08-portal-lab-docs'),
    44: (M0 + 's08-portal-lab-docs', M0 + 's07-native-journey'),
    43: (M0 + 's07-native-journey', M0 + 's06-web-runtime-ui'),
    42: (M0 + 's06-web-runtime-ui', M0 + 's05-web-locale-leaf'),
    41: (M0 + 's05-web-locale-leaf', M0 + 's04-wallet-release'),
    40: (M0 + 's04-wallet-release', M0 + 's03-core-messaging'),
    39: (M0 + 's03-core-messaging', M0 + 's02-core-contracts-storage'),
    38: (M0 + 's02-core-contracts-storage', M0 + 's01-tooling'),
    37: (M0 + 's01-tooling', 'main'),
    35: ('claude/loving-einstein-xgzvdy-journey', 'claude/loving-einstein-xgzvdy'),
    31: ('review/codebase-security-20261104-94554ec', 'main'),
    29: ('claude/loving-einstein-xgzvdy-decisions', 'main'),
    28: ('claude/loving-einstein-xgzvdy', 'autonomous/completion-20261102'),
    27: ('claude/quirky-knuth-3s6ysy', 'main'),
    26: ('autonomous/completion-20261102', 'main'),
}

# ---- dispositions (hand-maintained; evidence in docs/consolidation/LEDGER.md) ----------------------------------
L3 = 'historical quarry: selective extraction (Phase 3); keep open/preserved until each delta has an outcome'
DISPOSITIONS = {
    'autonomous/completion-20261102': L3,
    'claude/loving-einstein-xgzvdy': L3,
    'claude/loving-einstein-xgzvdy-journey': L3 + ' (F01/F03/F06 attempts)',
    'claude/vibrant-cray-ny4gum': L3 + ' (modern extraction of #37/#38/#40-#43; #56 and #81 share this head)',
    'chatgpt/zero-codex-continuation-spec-20261109': 'close as superseded (owner-approved)',
    'claude/p2p-offramp-prompt-lqcgno': 'close as superseded (owner-approved)',
    'claude/quirky-knuth-3s6ysy': 'close: stale next-run prompt, not executed',
    'chatgpt/zero-codex/audit-evm-schema-20261110': 'integrated: final ledger file imported as one commit',
    'chatgpt/zero-codex/qualify-pr61-20261110': 'integrated: final handoff file imported as one commit',
    'chatgpt/zero-codex/docs-collaboration-20261117': 'integrated: handoff file imported (stale-base deletions dropped)',
    'chatgpt/zero-codex/docs-python-baseline-20261116': 'selectively extracted: one-line OPERATOR.md change (stale-base deletions dropped)',
    'chatgpt/zero-codex/g25-public-endpoint-regression-20261110': 'already integrated (patch-equivalent; PR #79 closed)',
    'chatgpt/zero-codex/http-buffer-lifecycle-20261110': 'already integrated (patch-equivalent; PR #80 closed)',
    'chatgpt/zero-codex/registry-concurrency-20261110': 'already integrated (patch-equivalent; PR #78 closed)',
    'claude/compassionate-gauss-uyhfih': 'preserved: T41-T47 admission appended to tasks/todo.md as history',
    'claude/friendly-dijkstra-nsi310': 'partially integrated: T33-T35 fixes present; T36-T40 open tasks recorded; keep preserved',
    'codex/setup-autonomous-agent-20261104': 'excluded: weaker predecessor of the hardened openai-agents.yml (write token, no default-branch guard); paid-agent automation not revived',
    'codex/solana-payout-docs-20261109': 'already integrated (patch-equivalent; README later extended on trunk)',
    'docs/offramp-research-tools-execution-plan-20261106': 'integrated: research plan imported',
    'feat/custodial-ledger-foundation': 'excluded: custodial ledger contradicts the noncustodial client-side ADR (owner-approved archive/delete)',
    'parallel/localization-blank-warning-20261113': 'contained by content: its blank-warning cases are a strict subset of trunk locale-catalog tests',
    'review/codebase-security-20261104-94554ec': 'preserved historical review: files imported under docs/reviews',
}


def _validate_ref(ref: str) -> str:
    if not isinstance(ref, str) or not ref or ref.startswith('-') or '\x00' in ref or any(ch.isspace() for ch in ref):
        raise ValueError(f'Invalid git ref: {ref!r}')
    return ref


def _run_git(repo: Path, *args: str, ok: bool = False) -> subprocess.CompletedProcess:
    result = subprocess.run(['git', '-C', str(repo), *args], capture_output=True, text=True, check=False)
    if result.returncode and not ok:
        raise RuntimeError(f'git {args}: {result.stderr.strip()}')
    return result


def build_ledger(repo, candidate_ref: str) -> dict:
    if not isinstance(repo, (str, os.PathLike)):
        raise ValueError('Invalid repository path')
    repo_str = os.fspath(repo)
    if not repo_str or '\x00' in repo_str:
        raise ValueError('Invalid repository path')
    repo_path = Path(repo_str)
    cand_ref = _validate_ref(candidate_ref)

    by_head: dict[str, list[tuple[int, str]]] = {}
    for number, (head_branch, base_branch) in PRS.items():
        by_head.setdefault(head_branch, []).append((number, base_branch))

    raw_branches = _run_git(repo_path, 'branch', '-r', '--format=%(refname:short)').stdout.splitlines()
    branches = [
        line.strip()[len('origin/'):]
        for line in raw_branches
        if line.strip().startswith('origin/') and line.strip() not in ('origin/HEAD', 'origin')
    ]

    cand = _run_git(repo_path, 'rev-parse', '--verify', '--end-of-options', f'{cand_ref}^{{commit}}').stdout.strip()
    main = _run_git(repo_path, 'rev-parse', '--verify', '--end-of-options', 'refs/remotes/origin/main^{commit}').stdout.strip()
    rows = []
    for branch in sorted(branches):
        _validate_ref(branch)
        ref = f'refs/remotes/origin/{branch}'
        head = _run_git(repo_path, 'rev-parse', '--verify', '--end-of-options', f'{ref}^{{commit}}').stdout.strip()
        ahead, behind = _run_git(repo_path, 'rev-list', '--left-right', '--count', f'{ref}...refs/remotes/origin/main').stdout.split()
        in_main = _run_git(repo_path, 'merge-base', '--is-ancestor', ref, main, ok=True).returncode == 0
        in_cand = _run_git(repo_path, 'merge-base', '--is-ancestor', ref, cand, ok=True).returncode == 0
        row = {
            'branch': branch,
            'head': head,
            'prs': [f'#{num}->{base}' for num, base in by_head.get(branch, [])],
            'ahead_main': int(ahead),
            'behind_main': int(behind),
            'in_main': in_main,
            'in_candidate': in_cand,
        }
        if not in_cand:
            cherry = _run_git(repo_path, 'cherry', cand, ref, ok=True).stdout.splitlines()
            row['unique_commits'] = sum(1 for line in cherry if line.startswith('+'))
            row['equivalent_commits'] = sum(1 for line in cherry if line.startswith('-'))
            base = _run_git(repo_path, 'merge-base', ref, main).stdout.strip()
            files = [f for f in _run_git(repo_path, 'diff', '--name-only', base, ref, '--').stdout.splitlines() if f]
            absent = []
            for file_path in files:
                a = _run_git(repo_path, 'rev-parse', '--verify', '--end-of-options', f'{ref}:{file_path}', ok=True)
                c = _run_git(repo_path, 'rev-parse', '--verify', '--end-of-options', f'{cand}:{file_path}', ok=True)
                av = a.stdout.strip() if a.returncode == 0 else None
                cv = c.stdout.strip() if c.returncode == 0 else None
                if av != cv:
                    absent.append((file_path, 'deleted-on-branch' if av is None else ('missing-in-candidate' if cv is None else 'differs')))
            row['branch_files'] = len(files)
            row['files_not_matching_candidate'] = len(absent)
            row['absent_by_area'] = dict(Counter('/'.join(f.split('/')[:2]) for f, _ in absent).most_common(8))
            row['missing_in_candidate'] = sum(1 for _, kind in absent if kind == 'missing-in-candidate')
        rows.append(row)
    return {'candidate': cand, 'main': main, 'branches': rows}


def disposition(row: dict, dispositions: dict | None = None) -> str:
    table = DISPOSITIONS if dispositions is None else dispositions
    branch = row['branch']
    if branch in table:
        return table[branch]
    if branch.startswith('chatgpt/zero-codex/d9-'):
        return 'contained by content: all 9 D9 regression tests present by name and passing; superseded fix not reapplied'
    if branch.startswith('claude/loving-einstein-xgzvdy-m0-'):
        return L3 + ' (reviewed m0 split)'
    if branch.startswith('claude/loving-einstein-xgzvdy-s'):
        return 'superseded by the reviewed m0 split (no PR); historical only'
    if row['in_main']:
        return 'already integrated (ancestor of main)'
    if row['in_candidate']:
        return 'integrate: ancestor of the integration candidate'
    return 'UNASSESSED'


def _escape_md_cell(value: str) -> str:
    return value.replace('\r', ' ').replace('\n', ' ').replace('|', '\\|')


def render_markdown(rows: list[dict], dispositions: dict | None = None) -> str:
    out = [
        '| Branch | Head | Open PR (-> base) | ahead/behind main | In main | In candidate | Unique / equivalent commits | Files differing from candidate | Disposition |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ]
    for row in rows:
        unique_col = '' if row['in_candidate'] else f"{row['unique_commits']} / {row['equivalent_commits']}"
        files_col = '' if row['in_candidate'] else f"{row['files_not_matching_candidate']}/{row['branch_files']} ({row['missing_in_candidate']} absent)"
        branch_cell = _escape_md_cell(row['branch'].replace('`', "'"))
        head_cell = _escape_md_cell(row['head'][:10])
        prs_cell = _escape_md_cell(', '.join(row['prs']) or '-')
        disp_cell = _escape_md_cell(disposition(row, dispositions))
        out.append(
            f"| `{branch_cell}` | `{head_cell}` | {prs_cell} | {row['ahead_main']}/{row['behind_main']} | "
            f"{'yes' if row['in_main'] else 'no'} | {'yes' if row['in_candidate'] else 'no'} | {unique_col} | {files_col} | {disp_cell} |"
        )
    return '\n'.join(out) + '\n'


def write_text_atomic_no_symlink(path, text: str) -> None:
    if not isinstance(path, (str, os.PathLike)):
        raise ValueError('Invalid output path')
    path_str = os.fspath(path)
    if not path_str or '\x00' in path_str:
        raise ValueError('Invalid output path')
    target = Path(path_str)
    try:
        info = os.lstat(target)
    except FileNotFoundError:
        info = None
    if info is not None and (stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode)):
        raise ValueError(f'Refusing to overwrite symlink or non-regular output path: {target}')
    parent = target.parent
    parent.mkdir(parents=True, exist_ok=True)
    tmp_path = parent / f'.{target.name}.{os.getpid()}.{secrets.token_hex(8)}.tmp'
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
    data = text.encode('utf-8')
    fd = os.open(tmp_path, flags, 0o644)
    try:
        view = memoryview(data)
        written = 0
        while written < len(data):
            written += os.write(fd, view[written:])
        os.fsync(fd)
    except Exception:
        os.close(fd)
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise
    os.close(fd)
    try:
        os.replace(tmp_path, target)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def main(argv=None) -> int:
    args = sys.argv[1:] if argv is None else list(argv)
    if len(args) not in (2, 3):
        print('Usage: python3 scripts/consolidation/branch-ledger.py <candidate-ref> <out.json> [out.md]', file=sys.stderr)
        return 2
    repo = os.environ.get('LEDGER_REPO', '.')
    ledger = build_ledger(repo, args[0])
    rows = ledger['branches']
    write_text_atomic_no_symlink(args[1], json.dumps(ledger, indent=1) + '\n')
    print(len(rows), 'branches;', sum(r['in_candidate'] for r in rows), 'contained in candidate;', sum(r['in_main'] for r in rows), 'in main')
    if len(args) == 3:
        write_text_atomic_no_symlink(args[2], render_markdown(rows))
        print('unassessed:', [r['branch'] for r in rows if disposition(r) == 'UNASSESSED'])
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (ValueError, RuntimeError, OSError) as exc:
        print(f'ERROR: {exc}', file=sys.stderr)
        sys.exit(1)
