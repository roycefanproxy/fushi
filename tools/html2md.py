import sys, re
from html.parser import HTMLParser
VOID={'meta','link','br','img','input','hr','path','line','rect','circle','polygon','polyline'}
class N:
    def __init__(s,tag,attrs,parent): s.tag=tag; s.a=dict(attrs); s.c=[]; s.p=parent
class B(HTMLParser):
    def __init__(s): super().__init__(convert_charrefs=True); s.root=N('root',[],None); s.cur=s.root
    def handle_starttag(s,t,a):
        n=N(t,a,s.cur); s.cur.c.append(n)
        if t not in VOID: s.cur=n
    def handle_endtag(s,t):
        if t in VOID: return
        n=s.cur
        while n and n.tag!=t: n=n.p
        if n: s.cur=n.p
    def handle_data(s,d): s.cur.c.append(d)
b=B(); b.feed(open(sys.argv[1]).read())
def cls(n): return n.a.get('class','').split()
def inline(n):
    out=''
    for c in n.c:
        if isinstance(c,str): out+=re.sub(r'\s+',' ',c)
        elif c.tag=='code': out+='`'+text(c)+'`'
        elif c.tag=='strong': 
            t=inline(c).strip(); out+='**'+t+'**' if t else ''
        elif c.tag=='a':
            h=c.a.get('href',''); t=inline(c)
            out+= f'[{t}]({h})' if h.startswith('http') else t
        elif c.tag=='span' and 'pill' in cls(c): out+='('+text(c)+')'
        elif c.tag=='span' and 'n' in cls(c): pass
        elif c.tag=='span' and 'st' in cls(c): out+='['+text(c).strip()+']'
        elif c.tag=='br': out+=' '
        else: out+=inline(c)
    return out
def text(n):
    return ''.join(c if isinstance(c,str) else text(c) for c in n.c)
def find(n,tag):
    for c in n.c:
        if not isinstance(c,str):
            if c.tag==tag: return c
            r=find(c,tag)
            if r: return r
lines=[]
def emit(s=''): lines.append(s)
def table(t):
    rows=[r for r in iter_tag(t,'tr')]
    md=[]
    for i,r in enumerate(rows):
        cells=[inline(c).strip().replace('|','\\|') for c in r.c if not isinstance(c,str) and c.tag in('td','th')]
        md.append('| '+' | '.join(cells)+' |')
        if i==0: md.append('|'+'---|'*len(cells))
    emit(); [emit(x) for x in md]; emit()
def iter_tag(n,tag):
    for c in n.c:
        if isinstance(c,str): continue
        if c.tag==tag: yield c
        else: yield from iter_tag(c,tag)
def lst(n,ordered):
    i=1
    for c in n.c:
        if isinstance(c,str) or c.tag!='li': continue
        emit(('%d. '%i if ordered else '- ')+inline(c).strip()); i+=1
    emit()
def walk(n):
    for c in n.c:
        if isinstance(c,str): continue
        t=c.tag; k=cls(c)
        if t in ('style','title','meta','link','nav','header','script'): continue
        if t=='h2':
            num=find(c,'span'); nn=text(num).strip() if num else ''
            emit(); emit(f'## {int(nn)}. {inline(c).strip()}' if nn else '## '+inline(c).strip()); emit()
        elif t=='h3': emit(); emit('### '+inline(c).strip()); emit()
        elif t=='h4': emit('**'+inline(c).strip()+'**'); emit()
        elif t=='p': emit(inline(c).strip()); emit()
        elif t=='ul': lst(c,False)
        elif t=='ol': lst(c,True)
        elif t=='table': table(c)
        elif t=='figure':
            svg=find(c,'svg'); cap=find(c,'figcaption')
            if svg is not None: emit('*Diagram:* '+svg.a.get('aria-label','')); emit()
            if cap is not None: emit('*'+inline(cap).strip()+'*'); emit()
        elif t=='div' and 'test' in k: emit('> '+inline(c).strip()); emit()
        elif t=='div' and 'legend' in k: continue
        elif t=='div' and 'm1tag' in k: continue
        elif t=='div' and 'partlabel' in k: emit(); emit('*'+text(c).strip()+'*'); emit()
        elif t=='div' and 'm1box' in k:
            emit(); emit('**[M1 box start]**'); emit(); walk(c); emit(); emit('**[M1 box end]**'); emit()
        elif t=='div' and 'dot' in k: continue
        else: walk(c)
walk(b.root)
out='\n'.join(lines)
out=re.sub(r'\n{3,}','\n\n',out).strip()+'\n'
sys.stdout.write(out)
