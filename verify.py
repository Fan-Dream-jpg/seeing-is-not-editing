"""Recalculate the paper's reported quantities and supplementary checks.
Run with Python 3.9+ from this directory, or pass the unpacked project root.
No dependencies, API calls or execution of generated programs.
"""
from pathlib import Path
from collections import defaultdict,Counter
from statistics import mean,pstdev,median
from itertools import product
import csv, json, random, sys, re, hashlib

if not __debug__:
    raise SystemExit('Use Python without -O so integrity checks are active.')
root=Path(sys.argv[1]) if len(sys.argv)>1 else Path(__file__).resolve().parent
main=root/'results/main'
def read(p):
    with p.open(encoding='utf-8-sig', newline='') as f:
        return list(csv.DictReader(f))
def n(r,j): return int(r[j])
def execq(r): return n(r,'Q_exec')
conds=['C0','C1','C1b','C2','C3']
contrasts=[('C1','C0'),('C1b','C1'),('C2','C1'),('C2','C1b'),('C3','C2'),('C3','C1')]
runs=read(main/'runs.csv')
sem=read(root/'scoring/sem_scores.csv')
for p in [main/'runs.csv',root/'scoring/sem_scores.csv']:
    print(p.name,hashlib.sha256(p.read_bytes()).hexdigest())
assert len(runs)==300 and len(sem)==100
byid=defaultdict(list)
for r in runs:
    assert execq(r)==sum(n(r,'E'+str(i)) for i in range(7))
    assert r['finish_reason']=='stop'
    byid[r['run_id']].append(r)
scores={r['run_id']:r for r in sem}
assert len(byid)==100 and scores.keys()==byid.keys()
cells=defaultdict(dict)
for rid,rows in byid.items():
    rows.sort(key=lambda r:n(r,'call_index'))
    c=rows[0]['condition']
    assert [n(r,'call_index') for r in rows]==list(range(1,1+{'C0':1,'C1':5}.get(c,3)))
    chosen=max(rows[:3],key=execq) if c=='C1' else rows[-1]
    assert [r for r in rows if n(r,'selected')]==[chosen]
    s=scores[rid]
    assert all(0<=n(s,'S'+str(i))<=2 for i in range(1,6))
    assert n(s,'Q_sem')==sum(n(s,'S'+str(i)) for i in range(1,6))
    assert n(s,'view')==2 and s['condition']==c and chosen['prompt_id']==s['prompt_id']
    k=(chosen['prompt_id'],n(chosen,'seed'))
    assert c not in cells[k]
    cells[k][c]={**chosen,**s}
assert len(cells)==20 and all(set(cs)==set(conds) for cs in cells.values())
keys=sorted(cells)
prompts=sorted({k[0] for k in keys})
assert len(prompts)==10 and keys==list(product(prompts,[1,2]))
eligible=[r for r in runs if n(r,'call_index')<=3]
assert len(eligible)==260
print('300 logged calls, 260 eligible, 100 run selections and both score sums verified.')
print('Condition, mean(pop_SD) exec, sem, E4 count, perfect count, means without E4 & S5, item means E0-E6 and S1-S5')
for c in conds:
    q=[cells[k][c] for k in keys]
    e=[execq(r) for r in q]
    s=[n(r,'Q_sem') for r in q]
    u=[mean(n(r,j) for r in q) for j in [f'E{i}' for i in range(7)]+[f'S{i}' for i in range(1,6)]]
    print(c, f'{mean(e):.2f}({pstdev(e):.2f}) {mean(s):.2f}({pstdev(s):.2f})',int(u[4]*20),e.count(7),round(mean(e)-u[4],2),round(mean(s)-u[-1],2),u)
def boot(d):
    g=random.Random(7)
    means=sorted(sum(d[g.randrange(len(d))] for _ in d)/len(d) for _ in range(10000))
    return means[250],means[9749]
def mc(d):
    g=random.Random(11)
    observed=abs(sum(d))
    return sum(abs(sum(x if g.random()<.5 else -x for x in d))>=observed for _ in range(10000))/10000
def exact(d):
    observed=abs(sum(d))
    return sum(abs(sum(s*x for s,x in zip(signs,d)))>=observed for signs in product([-1,1],repeat=len(d)))/2**len(d)
print('Pairs ordered by prompt and replicate. Bootstrap 95% percentile intervals and 2-sided sign-flip tests. No multiplicity adjustment.')
print('A-B, outcome, mean diff, 20-pair CI and Monte Carlo p, 10-prompt CI and exact p, prompt differences in task order')
for a,b in contrasts:
    for j in ['Q_exec','Q_sem']:
        d=[n(cells[k][a],j)-n(cells[k][b],j) for k in keys]
        t=[mean(d[i:i+2]) for i in range(0,len(d),2)]
        print(a+'-'+b,j,f'{mean(d):+.2f}',boot(d),f'{mc(d):.4f}',boot(t),f'{exact(t):.8f}',t)
print('Feedback inferred from feedback.mjs and source checks. Counts are messages, not independent tasks.')
for c in ['C1b','C2','C3']:
    q=[rows for rows in byid.values() if rows[0]['condition']==c]
    print(c, 'perfect by round', [sum(execq(rows[j])==7 for rows in q) for j in range(3)])
    p=[(r,s) for rows in q for r,s in zip(rows,rows[1:])]
    print(c,'previously perfect',sum(execq(r)==7 for r,s in p), 'then dropped',sum(execq(r)==7 and execq(s)<7 for r,s in p))
    if c=='C3':
        assert all(n(s,'imgs')==2 for r,s in p)
        def caption(r):
            if not n(r,'E3'): return 'empty'
            if not n(r,'E4'): return 'names missing'
            if not n(r,'E5') or not n(r,'E6'):return 'motion/drag only'
            return 'visible template'
        print('C3 caption branches',dict(Counter(caption(r) for r,s in p)))
        print('missing names from E4 details, if present in source data:')
        for r,s in p:
            if caption(r)!='names missing': continue
            fname=r['run_id']+'_r'+r['round']
            f=main/'shots'/fname/'checks.json'
            if f.exists():
                detail=json.loads(f.read_text(encoding='utf-8-sig'))['checks']['E4']['detail']
                print(fname,[g['name'] for g in detail['groups'] if not g['matched']])
print('Timing. Generator durations rounded in original run.log. Render_ms excludes generation.')
elapsed={}
if (main/'run.log').exists():
    data=(main/'run.log').read_text(encoding='utf-16')
    for c,t,s,i,sec,tok in re.findall(r'\[(C\w+)\] (eval_\d+) seed=(\d+) (?:round|sample) (\d+)/\d+.*? (\d+)s .*?out=(\d+)tok',data):
        elapsed[(t+'-'+c+'-s'+s,int(i))]=(int(sec),int(tok))
    assert len(elapsed)==300, len(elapsed)
print('condition, calls, tokens in/out, median render seconds per call, median logged generation seconds per call, median run sum(generation+render) seconds excluding other overhead')
for c in conds:
    q=[r for r in eligible if r['condition']==c]
    sec=[]; total=defaultdict(float)
    for r in q:
        if not elapsed:continue
        secs,tokens=elapsed[(r['run_id'],n(r,'call_index'))]
        assert tokens==n(r,'tokens_out')
        sec.append(secs)
        total[r['run_id']]+=secs+n(r,'render_ms')/1000
    print(c,len(q),sum(n(r,'tokens_in') for r in q),sum(n(r,'tokens_out') for r in q),round(median(n(r,'render_ms') for r in q)/1000,4),median(sec) if sec else '-',round(median(total.values()),2) if sec else '-')
print('Figure 2: declaration difference, other six checks, total difference')
for a,b in [('C2','C1b'), ('C3','C2'), ('C3','C1')]:
    total=sum(execq(cells[k][a])-execq(cells[k][b]) for k in keys)
    ediff=sum(n(cells[k][a],'E4')-n(cells[k][b],'E4') for k in keys)
    print(a,b,ediff/20,(total-ediff)/20,total/20,'share',round(ediff*100/total,1))
print('Post hoc: C1 reselection over original first 3 candidates, breaking ties by earliest call.')
def q6(r): return execq(r)-n(r,'E4')
first3=[rr[:3] for rr in byid.values() if rr[0]['condition']=='C1']
print('Distinct HTML digests per trio:',dict(Counter(len(set(r['html_sha8'] for r in g)) for g in first3)))
print('Ties at original maximum:',sum(sum(execq(r)==max(map(execq,g)) for r in g)>1 for g in first3))
print('Changed selections',[g[0]['run_id'] for g in first3 if max(g,key=execq)!=max(g,key=q6)])
for func in [execq,q6]:
    print('Selection by',func.__name__,'mean over remaining six checks',mean(q6(max(g,key=func)) for g in first3))
print('C2 minus C1b, contributions from the remaining six checks:')
for k in keys:
    diff=q6(cells[k]['C2'])-q6(cells[k]['C1b'])
    if diff:print(k,diff)
for c in conds+['pooled']:
    perfect=[n(r,'Q_sem') for cs in cells.values() for cc,r in cs.items() if execq(r)==7 and c in (cc,'pooled')]
    print(c,'semantics among 7/7: n,min,median,max',len(perfect),min(perfect),median(perfect),max(perfect))
print('Holm adjustment over the first five contrasts x two endpoints (excludes C3 vs C1).')
tests=[]
for a,b in contrasts[:-1]:
    for j in ['Q_exec','Q_sem']:
        d=[n(cells[k][a],j)-n(cells[k][b],j) for k in keys]
        tests.append((mc(d),a,b,j))
prev=0
for i,(p,a,b,j) in enumerate(sorted(tests)):
    prev=max(prev,min(1,(len(tests)-i)*p))
    print(a+'-'+b,j,round(p,4),round(prev,4))
if (main/'html').exists():
    print('Archive consistency checks')
    assert hashlib.sha256((root/'prompts/eval.jsonl').read_bytes()).hexdigest()=='8ab5a33803a5c3af15490594aa01c32aca45f3d75f8c44211677d5d034becdd7'
    judge_ver=Counter()
    for r in runs:
        rid=r['run_id']
        fname=rid+('_k'+r['call_index'] if r['condition']=='C1' else '_r'+r['round'])
        assert hashlib.sha256((main/'html'/(fname+'.html')).read_bytes()).hexdigest()[:8]==r['html_sha8']
        render=json.loads((main/'shots'/fname/'render.json').read_text(encoding='utf8'))
        for view in ['t0','t1000','view_b']:
            img=main/'shots'/fname/(view+'.png')
            assert hashlib.sha256(img.read_bytes()).hexdigest()==render['shots'][view]['sha256']
        ch=json.loads((main/'shots'/fname/'checks.json').read_text(encoding='utf8'))
        assert all(ch['checks']['E'+str(j)]['pass']==n(r,'E'+str(j)) for j in range(7))
        if n(r,'selected'):
            key=hashlib.sha256(f"{r['prompt_id']}|{r['html_sha8']}|2".encode()).hexdigest()[:16]
            j=json.loads((root/'scoring/cache'/(key+'.json')).read_text(encoding='utf8'))
            assert all(j['S'+str(i)]==n(scores[rid],'S'+str(i)) for i in range(1,6))
            judge_ver[(j.get('judge_model'),j['at'][:10])]+=1
    print('900 full PNG digests, 300 HTML SHA prefixes and 300 binary check vectors agree. Cached judge items agree:',judge_ver)
    for k,expected in [('eval_01-C3-s1',[6,7,7]),('eval_03-C3-s2',[2,6,7]),('eval_09-C3-s1',[6,6,7])]:
        seq=[execq(r) for r in byid[k]]
        assert seq==expected
        print('Figure 3', k,seq,n(scores[k],'Q_sem'))
    for f in ['t0.png','t1000.png','view_b.png']:
        p=[(main/'shots'/('eval_03-C3-s2_r'+i)/f).read_bytes() for i in ['2','3']]
        assert (p[0]==p[1])==(f!='view_b.png')
        print('Frog R2=R3',f,p[0]==p[1])
    if len(sys.argv)>2:
        paper=Path(sys.argv[2])
        for f in ('01-C3-s1_r3','03-C3-s2_r3','09-C3-s1_r3'):
            assert (main/'shots'/('eval_'+f)/'t0.png').read_bytes()==(paper/(f+'.png')).read_bytes()
            print('Figure 3 matched',f)
