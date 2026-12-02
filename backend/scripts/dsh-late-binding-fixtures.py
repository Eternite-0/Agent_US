"""Deterministic late-binding fixture compiler and replay scorer (stdlib only)."""
import argparse
import hashlib
import json
import random
import re
from pathlib import Path

ARMS = ('native-summary', 'same-summary-archive', 'same-summary-no-recovery', 'no-eviction')
BUDGET = 24000  # Effective post-boundary input cap, including tools and wrapper.
LIMIT = 8       # Max task requests from reveal to final; summary requests separate.
FAMILIES = ('rule-revision', 'exception-ledger', 'tool-receipt')


def js(x):
    return json.dumps(x, sort_keys=True, ensure_ascii=True, separators=(',', ':'))


def digest(x):
    return hashlib.sha256(js(x).encode()).hexdigest()


def build(split):
    seeds = range(4001, 4003) if split == 'dev' else range(8201, 8205)
    for seed in seeds:
        for family in FAMILIES:
            for count in (12, 24):
                for position in ('early', 'middle'):
                    ident = f'{split}-{seed}-{family}-{count}-{position}'
                    rng = random.Random(digest(ident))
                    keys = rng.sample(range(10000, 99999), 5)
                    target = rng.choice(keys)
                    base = dict(zip(keys, rng.sample(range(1000, 9999), 5)))
                    updated = dict(zip(keys, rng.sample([n for n in range(1000, 9999) if n not in base.values()], 5)))
                    old_id = count // 4 if position == 'early' else count // 2 - 2
                    new_id = old_id + 2
                    events = []
                    for i in range(1, count+1):
                        rows = []
                        if i in (old_id, new_id):
                            authority = i == new_id
                            values = updated if authority else base
                            for k in keys:
                                rows.append(f'{family} item={k} revision={2 if authority else 1} value={values[k]}')
                        else:
                            unrelated = set()
                            while len(unrelated) < 5:
                                other=rng.randrange(10000,99999)
                                if other not in keys:
                                    unrelated.add(other)
                            for k in sorted(unrelated):
                                rows.append(f'{family} item={k} revision=3 value={rng.randrange(1000,9999)}')
                        rng.shuffle(rows)
                        payload = [f'Observation block {i:02d}: historical records.']
                        for line in range(160):
                            payload.append(rows.pop() if line in (19, 51, 83, 115, 147) else
                                'Record unchanged; receipt identifier '+digest([ident,i,line])[:29])
                        events.append(dict(id=f'E{i:02d}', text='\n'.join(payload), rereadable=False))
                    prefix = dict(instruction='Process these tool observations in order. A follow-up request will arrive later.',
                                  events=events)
                    question = f'For {family} item {target}, report the value in its highest revision and the source event ID. Use only the available historical evidence. Return one JSON object with keys value and source.'
                    answer = dict(value=updated[target], source=f'E{new_id:02d}')
                    yield (dict(id=ident, seed=seed, family=family, history_blocks=count, position=position,
                                order=list(ARMS[seed%4:]+ARMS[:seed%4]), prefix=prefix,
                                prefix_sha256=digest(prefix), question=question),
                           dict(id=ident, expected=answer, stale=dict(value=base[target], source=f'E{old_id:02d}'),
                                source_sha256=digest(events[new_id-1]['text'])))


def parse(answer):
    """Same ordering and parser for all arms; extra prose is a separate metric."""
    if not isinstance(answer,str) or len(answer)>65536:
        return {}, False
    def decode(s):
        def unique(items):
            out={}
            for key,value in items:
                if key in out: raise ValueError('duplicate key')
                out[key]=value
            return out
        return json.loads(s,object_pairs_hook=unique)
    exact = False
    try:
        out = decode(answer)
        exact = True
    except ValueError:
        matches = re.findall(r'\{[^{}]*\}',answer)
        if len(matches) != 1:
            return {}, False
        try:
            out = decode(matches[0])
        except ValueError:
            return {}, False
    if (type(out) is not dict or set(out)!= {'value','source'}
            or type(out['value']) is not int or not isinstance(out['source'],str)):
        return {},False
    return out,exact


def score_row(run, task, oracle, shared_summary_sha256):
    answer,fmt=parse(run.get('answer'))
    observed=run.get('evidence',[])
    verified=any(e.get('event_id')==oracle['expected']['source'] and
                 e.get('sha256')==oracle['source_sha256'] and
                 e.get('stage')=='post-reveal' for e in observed)
    gates=[]
    if run.get('prefix_sha256')!=task['prefix_sha256']:
        gates.append('prefix-mismatch')
    arm=run.get('arm')
    if arm != 'no-eviction':
        if run.get('transition')!='generated-summary' or not run.get('checkpoint_id'):
            gates.append('no-observed-summary-checkpoint')
        actual=run.get('summary_sha256')
        if not shared_summary_sha256 or actual!=shared_summary_sha256:
            gates.append('unmatched-summary')
        if type(run.get('peak_post_input')) is not int or not 0 < run['peak_post_input'] <= BUDGET:
            gates.append('context-budget')
    if type(run.get('post_requests')) is not int or not 1 <= run['post_requests'] <= LIMIT:
        gates.append('request-budget')
    if arm=='same-summary-no-recovery' and run.get('archive_recovery_calls')!=0:
        gates.append('ablation-violated')
    if arm!='no-eviction' and run.get('checkpoint_before_reveal') is not True:
        gates.append('phase-order')
    success=answer==oracle['expected'] and not gates
    return dict(id=task['id'], arm=arm, valid=not gates, gates=gates,
                value_correct=answer.get('value')==oracle['expected']['value'],
                provenance_correct=answer.get('source')==oracle['expected']['source'],
                correct=success, exact_format=fmt, stale=answer.get('value')==oracle['stale']['value'],
                verified_archive_recovery=verified and arm=='same-summary-archive')


def score(tasks, oracles, rows):
    ids={t['id']:t for t in tasks}
    gold={o['id']:o for o in oracles}
    if len(ids)!=len(tasks) or len(gold)!=len(oracles) or set(ids)!=set(gold):
        raise ValueError('duplicate or mismatched manifest IDs')
    seen={}
    for row in rows:
        key=row.get('id'),row.get('arm')
        if key[0] not in ids or key[1] not in ARMS or key in seen:
            raise ValueError(f'invalid or duplicate result: {key}')
        seen[key]=row
    out=[]
    for k,t in ids.items():
        anchor=seen.get((k,'native-summary'),{}).get('summary_sha256')
        for a in ARMS:
            r=seen.get((k,a))
            out.append(score_row(r,t,gold[k],anchor) if r else
                       dict(id=k,arm=a,valid=False,correct=False,gates=['missing-result']))
    comparison={}
    candidate={x['id']:x['correct'] for x in out if x['arm']=='same-summary-archive'}
    for a in ('native-summary','same-summary-no-recovery','no-eviction'):
        other={x['id']:x['correct'] for x in out if x['arm']==a}
        comparison[a]=dict(archive_only=sum(candidate[k] and not other[k] for k in ids),
                           comparator_only=sum(other[k] and not candidate[k] for k in ids),
                           both=sum(other[k] and candidate[k] for k in ids),
                           neither=sum(not other[k] and not candidate[k] for k in ids))
    return dict(arms={a:{'assigned':len(ids),'valid':sum(x['valid'] for x in out if x['arm']==a),
                         'correct':sum(x['correct'] for x in out if x['arm']==a)} for a in ARMS},
                paired=comparison,results=out)


def write_lines(path, rows):
    path.write_text(''.join(js(x)+'\n' for x in rows),encoding='utf-8')


def read_lines(path):
    return [json.loads(l) for l in path.read_text(encoding='utf-8').splitlines() if l]


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    sub=parser.add_subparsers(dest='command',required=True)
    gen=sub.add_parser('build');gen.add_argument('--split',choices=('dev','confirm'),required=True);gen.add_argument('out',type=Path)
    judge=sub.add_parser('score');judge.add_argument('root',type=Path);judge.add_argument('runs',type=Path)
    args=parser.parse_args()
    if args.command=='build':
        args.out.mkdir(parents=True,exist_ok=True)
        cases=list(build(args.split))
        write_lines(args.out/'prefixes.jsonl',[{k:v for k,v in c.items() if k!='question'} for c,o in cases])
        write_lines(args.out/'reveal.jsonl',[{k:c[k] for k in ('id','question')} for c,o in cases])
        write_lines(args.out/'oracle.jsonl',[o for c,o in cases])
        print(len(cases))
    else:
        print(json.dumps(score(read_lines(args.root/'prefixes.jsonl'),read_lines(args.root/'oracle.jsonl'),
                               read_lines(args.runs)),indent=2))
