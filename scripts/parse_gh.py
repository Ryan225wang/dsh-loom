import re, sys, glob, os

def norm(t):
    return t.replace('\\\\_', '_').replace('\\_', '_').replace('\\\\[', '[').replace('\\\\]', ']')

def items(path):
    raw = norm(open(path, encoding='utf-8', errors='replace').read())
    out = []
    names = list(re.finditer(r'"full_name":\s*"([^"]+)"', raw))
    for i, m in enumerate(names):
        window = raw[m.end(): names[i+1].start() if i+1 < len(names) else len(raw)]
        dm = re.search(r'"description":\s*(null|"(?:[^"\\]|\\.)*")', window)
        sm = re.search(r'"stargazers_count":\s*(\d+)', window)
        if not sm:
            continue
        desc = ''
        if dm and dm.group(1) != 'null':
            desc = dm.group(1).strip('"').replace('\\n', ' ').replace('\\"', '"')
        out.append((int(sm.group(1)), m.group(1), desc))
    return out

seen = {}
for p in sys.argv[1:]:
    for stars, name, desc in items(p):
        if name not in seen or stars > seen[name][0]:
            seen[name] = (stars, desc)

DSH = re.compile(r'dsh|deepseek.?harness', re.I)
rows = [(n, s, d) for n, (s, d) in seen.items() if DSH.search(n + ' ' + d)]
rows.sort(key=lambda r: -r[1])
print(f'== {len(rows)} DSH-related of {len(seen)} parsed ==')
for name, stars, desc in rows:
    print(f'{stars:>7}  {name}\n         {desc[:170]}')