# Generator for inventory-2026-12-06-r3.json. Usage: python3 inventory-2026-12-06-r3.py <dir-with-prs3.tsv> <out.json> <main-sha>
# prs3.tsv = gh api repos/<o>/<r>/pulls?state=all paged: number,state,merged,draft,head.ref,head.sha,base.ref,title (TSV). Requires full unshallowed clone.
import subprocess as sp, json, sys, collections, datetime, os
S,OUT,MAIN=sys.argv[1],sys.argv[2],sys.argv[3]
def need(c,msg):
  if not c: sys.exit('REFUSED: '+msg)
def run(a,ok=(0,),inp=None):
  p=sp.run(['git',*a],capture_output=True,text=True,input=inp)
  if p.returncode not in ok: sys.exit(f'FAIL git {a[:3]} rc={p.returncode} {p.stderr[:200]}')
  return p
g=lambda *a: run(a).stdout.strip()
# preflight
need(g('rev-parse','--is-shallow-repository')=='false','shallow')
need(not g('replace','-l'),'replace refs')
gd=g('rev-parse','--git-common-dir')
need(not (os.path.exists(f'{gd}/info/grafts') and open(f'{gd}/info/grafts').read().strip()),'grafts')
def snap(): return dict(l.split(' ',1)[::-1] for l in g('for-each-ref','--format=%(objectname) %(refname)','refs/remotes/origin/').splitlines())
s0=snap(); base=s0.pop('refs/remotes/origin/main'); s0.pop('refs/remotes/origin/HEAD',None)
need(base==MAIN,f'main moved {base}')
cap=datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
mainset=set(g('rev-list',base).split())
prs=collections.defaultdict(list)
for l in open(f'{S}/prs3.tsv'):
  n,st,m,d,ref,sha,bref,t=l.rstrip('\n').split('\t'); prs[ref].append(dict(number=int(n),state='merged' if m=='true' else st,draft=d=='true',head_sha=sha,base_ref=bref,title=t))
rows={};pids={}
for ref,tip in sorted(s0.items()):
  n=ref[len('refs/remotes/origin/'):]
  need(g('cat-file','-t',tip)=='commit','check failed')
  anc=run(['merge-base','--is-ancestor',tip,base],ok=(0,1)).returncode==0
  mb=g('merge-base',tip,base); ah,bh=map(int,g('rev-list','--left-right','--count',f'{tip}...{base}').split())
  tipset=set(g('rev-list',tip).split()); 
  need((len(tipset-mainset),len(mainset-tipset))==(ah,bh),f'count xcheck {n}')
  plus=[l.split()[1] for l in g('cherry',base,tip).splitlines() if l.startswith('+')]
  if anc: need(ah==0 and mb==tip and not plus,f'invariant {n}')
  # Empty non-merge commits (tree == single parent tree) have no patch-id: record separately,
  # exclude from patch arithmetic. Any other commit lacking a patch-id is refused.
  empty=[]
  for c in plus:
    par=g('rev-list','--parents','-n','1',c).split()[1:]
    if len(par)==1 and g('rev-parse',c+'^{tree}')==g('rev-parse',par[0]+'^{tree}'): empty.append(c)
  plus=[c for c in plus if c not in empty]
  pm={}
  if plus:
    for l in run(['patch-id','--stable'],inp=g('show','--format=commit %H',*plus)+'\n').stdout.splitlines(): p,c=l.split(); pm[c]=p
  need(set(pm)==set(plus),f'missing patch-id for non-empty commit(s) in {n}: {sorted(set(plus)-set(pm))[:3]}')
  pids[n]=set(pm.values())
  rows[n]=dict(branch=n,ref=ref,tip_sha=tip,is_ancestor_of_main=anc,merge_base=mb,ahead=ah,behind=bh,unmatched_commits=[{'commit':c,'patch_id':pm[c]} for c in plus],no_content_commits=empty,last_commit_date=g('log','-1','--format=%cs',tip),prs=prs.get(n,[]))
for n,r in rows.items():
  ids=pids[n]
  if r['is_ancestor_of_main']: r['graph_patch_class']='ancestor-of-main'
  elif not r['unmatched_commits']: r['graph_patch_class']='patch-equivalent-candidate'
  else:
    sup=[m for m,o in pids.items() if m!=n and ids<=o and (len(o)>len(ids) or m<n)]
    if sup: r['graph_patch_class']='patch-contained-candidate'; r['contained_in']=sorted(sup,key=lambda m:len(pids[m]))[:3]
    else: r['graph_patch_class']='unmatched-patches'
s1=snap(); s1.pop('refs/remotes/origin/HEAD',None)
need(s1.pop('refs/remotes/origin/main')==base and s1==s0,'refs drifted during run')
json.dump(dict(snapshot=dict(captured_at=cap,base_ref='refs/remotes/origin/main',base_sha=base,main_reachable_commits=len(mainset),scope='all refs/remotes/origin/* except main and HEAD',branch_count=len(rows),git=g('version'),preflight='not shallow; no replace refs; no grafts; refs identical at start and end; strict git exit codes',invariants='ancestor => ahead 0, merge_base==tip, no unmatched commits; ahead/behind == rev-list set differences',note='graph_patch_class is graph/patch evidence only; semantic dispositions live in docs/consolidation/LEDGER.md'),branches=list(rows.values())),open(OUT,'w'),indent=1)
print(cap,len(rows),collections.Counter(r['graph_patch_class'] for r in rows.values()))
