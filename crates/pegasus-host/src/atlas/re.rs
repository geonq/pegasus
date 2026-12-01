//! A small backtracking regex engine, so Atlas needs no crate beyond the ones already locked.
//! It supports exactly the syntax Atlas's own static patterns use: literals, `.`, classes (`[a-z]`,
//! `[^x]`, `\w \s \d` inside), `\b`, `^ $`, groups (capturing and `(?:)`), `|`, `* + ? {n} {n,} {n,m}`
//! with lazy `?` variants, and the flags `(?i) (?m) (?s)`. Not supported (and never needed): look-around,
//! back-references, named groups, Unicode classes. Matching is leftmost, first-alternative-wins, like
//! Perl and Python; `\w` and `\s` are Unicode-aware, `\d` is ASCII.
//! shortcut: plain backtracking has no linear-time guarantee; every pattern is a reviewed constant of
//! this crate, so upgrade to the `regex` crate only if patterns ever come from a user.
use std::borrow::Cow;
use std::ops::Index;

const NONE: usize = usize::MAX;

#[derive(Clone, Copy, Default)]
struct Flags {
    i: bool,
    m: bool,
    s: bool,
}

#[derive(Clone)]
enum Item {
    Range(char, char),
    Perl(char),
}

#[derive(Clone)]
struct Class {
    items: Vec<Item>,
    neg: bool,
    ci: bool,
}

#[derive(Clone)]
enum Ast {
    Char(char, bool),
    Any(bool),
    Class(Class),
    Bol(bool),
    Eol(bool),
    WordB(bool),
    Cat(Vec<Ast>),
    Alt(Vec<Ast>),
    Rep(Box<Ast>, u32, Option<u32>, bool),
    Group(Box<Ast>, usize),
}

struct Parser {
    s: Vec<char>,
    i: usize,
    groups: usize,
}

type PResult<T> = Result<T, String>;

impl Parser {
    fn peek(&self) -> Option<char> {
        self.s.get(self.i).copied()
    }
    fn eat(&mut self, c: char) -> bool {
        if self.peek() == Some(c) {
            self.i += 1;
            true
        } else {
            false
        }
    }
    fn alt(&mut self, flags: &mut Flags) -> PResult<Ast> {
        let mut branches = vec![self.cat(flags)?];
        while self.eat('|') {
            branches.push(self.cat(flags)?);
        }
        Ok(if branches.len() == 1 { branches.pop().expect("one branch") } else { Ast::Alt(branches) })
    }
    fn cat(&mut self, flags: &mut Flags) -> PResult<Ast> {
        let mut parts = vec![];
        while let Some(c) = self.peek() {
            if c == '|' || c == ')' {
                break;
            }
            if let Some(atom) = self.atom(flags)? {
                parts.push(self.quantified(atom)?);
            }
        }
        Ok(Ast::Cat(parts))
    }
    fn number(&mut self) -> Option<u32> {
        let start = self.i;
        while self.peek().is_some_and(|c| c.is_ascii_digit()) {
            self.i += 1;
        }
        self.s[start..self.i].iter().collect::<String>().parse().ok()
    }
    fn quantified(&mut self, atom: Ast) -> PResult<Ast> {
        let (min, max) = match self.peek() {
            Some('*') => (0, None),
            Some('+') => (1, None),
            Some('?') => (0, Some(1)),
            Some('{') => {
                let save = self.i;
                self.i += 1;
                let parsed = self.number().and_then(|lo| {
                    if self.eat('}') {
                        Some((lo, Some(lo)))
                    } else if self.eat(',') {
                        let hi = self.number();
                        self.eat('}').then_some((lo, hi))
                    } else {
                        None
                    }
                });
                match parsed {
                    Some(r) => {
                        self.i -= 1; // the shared `self.i += 1` below steps over the closing brace
                        r
                    }
                    None => {
                        self.i = save;
                        return Ok(atom);
                    }
                }
            }
            _ => return Ok(atom),
        };
        self.i += 1;
        let greedy = !self.eat('?');
        Ok(Ast::Rep(Box::new(atom), min, max, greedy))
    }
    fn atom(&mut self, flags: &mut Flags) -> PResult<Option<Ast>> {
        let c = self.peek().ok_or("unexpected end")?;
        self.i += 1;
        Ok(Some(match c {
            '(' => {
                if self.eat('?') {
                    if self.eat(':') {
                        let mut inner = *flags;
                        let ast = self.alt(&mut inner)?;
                        self.close()?;
                        return Ok(Some(ast));
                    }
                    // (?ims) or (?-ims): flags for the rest of the enclosing group
                    let mut on = true;
                    while let Some(f) = self.peek() {
                        self.i += 1;
                        match f {
                            ')' => return Ok(None),
                            '-' => on = false,
                            'i' => flags.i = on,
                            'm' => flags.m = on,
                            's' => flags.s = on,
                            other => return Err(format!("unsupported group syntax (?{other}")),
                        }
                    }
                    return Err("unclosed group".into());
                }
                self.groups += 1;
                let index = self.groups;
                let mut inner = *flags;
                let ast = self.alt(&mut inner)?;
                self.close()?;
                Ast::Group(Box::new(ast), index)
            }
            '[' => Ast::Class(self.class(flags.i)?),
            '.' => Ast::Any(flags.s),
            '^' => Ast::Bol(flags.m),
            '$' => Ast::Eol(flags.m),
            '\\' => self.escape(flags)?,
            '*' | '+' | '?' => return Err(format!("nothing to repeat before {c}")),
            c => Ast::Char(c, flags.i),
        }))
    }
    fn close(&mut self) -> PResult<()> {
        if self.eat(')') { Ok(()) } else { Err("unclosed group".into()) }
    }
    fn escape(&mut self, flags: &Flags) -> PResult<Ast> {
        let c = self.peek().ok_or("dangling backslash")?;
        self.i += 1;
        Ok(match c {
            'b' => Ast::WordB(false),
            'B' => Ast::WordB(true),
            'w' | 'W' | 's' | 'S' | 'd' | 'D' => Ast::Class(Class { items: vec![Item::Perl(c)], neg: false, ci: false }),
            'n' => Ast::Char('\n', false),
            'r' => Ast::Char('\r', false),
            't' => Ast::Char('\t', false),
            c if c.is_ascii_alphanumeric() => return Err(format!("unsupported escape \\{c}")),
            c => Ast::Char(c, flags.i),
        })
    }
    fn class(&mut self, ci: bool) -> PResult<Class> {
        let neg = self.eat('^');
        let mut items: Vec<Item> = vec![];
        let mut first = true;
        loop {
            let c = self.peek().ok_or("unclosed class")?;
            self.i += 1;
            if c == ']' && !first {
                break;
            }
            first = false;
            let lo = if c == '\\' {
                let e = self.peek().ok_or("dangling backslash")?;
                self.i += 1;
                match e {
                    'w' | 'W' | 's' | 'S' | 'd' | 'D' => {
                        items.push(Item::Perl(e));
                        continue;
                    }
                    'n' => '\n',
                    'r' => '\r',
                    't' => '\t',
                    e => e,
                }
            } else {
                c
            };
            // `a-z` is a range unless the dash is last.
            if self.peek() == Some('-') && self.s.get(self.i + 1).is_some_and(|n| *n != ']') {
                self.i += 1;
                let mut hi = self.peek().ok_or("unclosed class")?;
                self.i += 1;
                if hi == '\\' {
                    hi = self.peek().ok_or("dangling backslash")?;
                    self.i += 1;
                }
                if hi < lo {
                    return Err("reversed class range".into());
                }
                items.push(Item::Range(lo, hi));
            } else {
                items.push(Item::Range(lo, lo));
            }
        }
        Ok(Class { items, neg, ci })
    }
}

#[derive(Clone)]
enum Inst {
    Char(char, bool),
    Any(bool),
    Class(usize),
    Split(usize, usize),
    Jmp(usize),
    Save(usize),
    Bol(bool),
    Eol(bool),
    WordB(bool),
    Match,
}

struct Compiler {
    insts: Vec<Inst>,
    classes: Vec<Class>,
}

impl Compiler {
    fn emit(&mut self, i: Inst) -> usize {
        self.insts.push(i);
        self.insts.len() - 1
    }
    fn node(&mut self, a: &Ast) {
        match a {
            Ast::Char(c, ci) => {
                self.emit(Inst::Char(*c, *ci));
            }
            Ast::Any(nl) => {
                self.emit(Inst::Any(*nl));
            }
            Ast::Class(c) => {
                self.classes.push(c.clone());
                let k = self.classes.len() - 1;
                self.emit(Inst::Class(k));
            }
            Ast::Bol(m) => {
                self.emit(Inst::Bol(*m));
            }
            Ast::Eol(m) => {
                self.emit(Inst::Eol(*m));
            }
            Ast::WordB(neg) => {
                self.emit(Inst::WordB(*neg));
            }
            Ast::Cat(v) => v.iter().for_each(|n| self.node(n)),
            Ast::Alt(v) => {
                let mut jumps = vec![];
                for (k, branch) in v.iter().enumerate() {
                    if k + 1 < v.len() {
                        let split = self.emit(Inst::Split(0, 0));
                        self.node(branch);
                        jumps.push(self.emit(Inst::Jmp(0)));
                        let next = self.insts.len();
                        self.insts[split] = Inst::Split(split + 1, next);
                    } else {
                        self.node(branch);
                    }
                }
                let end = self.insts.len();
                for j in jumps {
                    self.insts[j] = Inst::Jmp(end);
                }
            }
            Ast::Group(inner, n) => {
                self.emit(Inst::Save(2 * n));
                self.node(inner);
                self.emit(Inst::Save(2 * n + 1));
            }
            Ast::Rep(inner, min, max, greedy) => {
                for _ in 0..*min {
                    self.node(inner);
                }
                let split_to = |c: &mut Compiler, at: usize, body: usize, exit: usize| {
                    c.insts[at] = if *greedy { Inst::Split(body, exit) } else { Inst::Split(exit, body) };
                };
                match max {
                    None => {
                        let split = self.emit(Inst::Split(0, 0));
                        self.node(inner);
                        self.emit(Inst::Jmp(split));
                        let exit = self.insts.len();
                        split_to(self, split, split + 1, exit);
                    }
                    Some(max) => {
                        let mut splits = vec![];
                        for _ in *min..*max {
                            splits.push(self.emit(Inst::Split(0, 0)));
                            self.node(inner);
                        }
                        let exit = self.insts.len();
                        for s in splits {
                            split_to(self, s, s + 1, exit);
                        }
                    }
                }
            }
        }
    }
}

enum Job {
    Try(usize, usize),
    Restore(usize, usize),
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

fn fold(c: char) -> char {
    if c.is_ascii() { c.to_ascii_lowercase() } else { c.to_lowercase().next().unwrap_or(c) }
}

fn perl(kind: char, c: char) -> bool {
    match kind {
        'w' => is_word(c),
        'W' => !is_word(c),
        's' => c.is_whitespace(),
        'S' => !c.is_whitespace(),
        'd' => c.is_ascii_digit(),
        _ => !c.is_ascii_digit(),
    }
}

impl Class {
    fn hit(&self, c: char) -> bool {
        let one = |c: char| self.items.iter().any(|it| match it {
            Item::Range(lo, hi) => (*lo..=*hi).contains(&c),
            Item::Perl(k) => perl(*k, c),
        });
        let found = one(c) || (self.ci && (one(fold(c)) || c.to_uppercase().next().is_some_and(one)));
        found != self.neg
    }
}

#[derive(Clone)]
pub struct Regex {
    pattern: String,
    insts: Vec<Inst>,
    classes: Vec<Class>,
    groups: usize,
    /// A literal every match starts with: the search jumps from hit to hit.
    prefix: Option<String>,
    /// An ASCII letter every match starts with, in either case.
    first_ci: Option<u8>,
}

impl Regex {
    pub fn new(pattern: &str) -> Result<Regex, String> {
        let mut p = Parser { s: pattern.chars().collect(), i: 0, groups: 0 };
        let mut flags = Flags::default();
        let ast = p.alt(&mut flags)?;
        if p.i < p.s.len() {
            return Err("unmatched )".into());
        }
        let mut c = Compiler { insts: vec![], classes: vec![] };
        c.emit(Inst::Save(0));
        c.node(&ast);
        c.emit(Inst::Save(1));
        c.emit(Inst::Match);
        let mut prefix = String::new();
        let mut first_ci = None;
        for inst in &c.insts[1..] {
            match inst {
                Inst::Char(ch, false) => prefix.push(*ch),
                Inst::Char(ch, true) if prefix.is_empty() && ch.is_ascii_alphabetic() => {
                    first_ci = Some(ch.to_ascii_lowercase() as u8);
                    break;
                }
                Inst::Save(_) if prefix.is_empty() => {}
                _ => break,
            }
        }
        Ok(Regex { pattern: pattern.to_string(), insts: c.insts, classes: c.classes, groups: p.groups, prefix: (!prefix.is_empty()).then_some(prefix), first_ci })
    }

    pub fn as_str(&self) -> &str {
        &self.pattern
    }

    fn exec(&self, text: &str, start: usize, caps: &mut [usize]) -> bool {
        caps.fill(NONE);
        let bytes = text.as_bytes();
        let mut stack = vec![Job::Try(0, start)];
        while let Some(job) = stack.pop() {
            let (mut pc, mut pos) = match job {
                Job::Restore(slot, old) => {
                    caps[slot] = old;
                    continue;
                }
                Job::Try(pc, pos) => (pc, pos),
            };
            loop {
                let next = |pos: usize| -> Option<(char, usize)> {
                    match bytes.get(pos) {
                        None => None,
                        Some(b) if *b < 128 => Some((*b as char, 1)),
                        Some(_) => text[pos..].chars().next().map(|c| (c, c.len_utf8())),
                    }
                };
                let ok = match &self.insts[pc] {
                    Inst::Match => return true,
                    Inst::Char(c, ci) => match next(pos) {
                        Some((ch, n)) if ch == *c || (*ci && fold(ch) == fold(*c)) => {
                            pos += n;
                            pc += 1;
                            true
                        }
                        _ => false,
                    },
                    Inst::Any(nl) => match next(pos) {
                        Some((ch, n)) if *nl || ch != '\n' => {
                            pos += n;
                            pc += 1;
                            true
                        }
                        _ => false,
                    },
                    Inst::Class(k) => match next(pos) {
                        Some((ch, n)) if self.classes[*k].hit(ch) => {
                            pos += n;
                            pc += 1;
                            true
                        }
                        _ => false,
                    },
                    Inst::Split(a, b) => {
                        stack.push(Job::Try(*b, pos));
                        pc = *a;
                        true
                    }
                    Inst::Jmp(a) => {
                        pc = *a;
                        true
                    }
                    Inst::Save(slot) => {
                        stack.push(Job::Restore(*slot, caps[*slot]));
                        caps[*slot] = pos;
                        pc += 1;
                        true
                    }
                    Inst::Bol(m) => {
                        let at = pos == 0 || (*m && bytes[pos - 1] == b'\n');
                        pc += 1;
                        at
                    }
                    Inst::Eol(m) => {
                        let at = pos == bytes.len() || (*m && bytes[pos] == b'\n');
                        pc += 1;
                        at
                    }
                    Inst::WordB(neg) => {
                        let before = text[..pos].chars().next_back().is_some_and(is_word);
                        let after = text[pos..].chars().next().is_some_and(is_word);
                        pc += 1;
                        (before != after) != *neg
                    }
                };
                if !ok {
                    break;
                }
            }
        }
        false
    }

    fn search(&self, text: &str, from: usize, caps: &mut [usize]) -> bool {
        let bytes = text.as_bytes();
        let mut s = from;
        loop {
            if let Some(p) = &self.prefix {
                match text[s..].find(p.as_str()) {
                    Some(o) => s += o,
                    None => return false,
                }
            } else if let Some(c) = self.first_ci {
                match bytes[s..].iter().position(|b| b.to_ascii_lowercase() == c) {
                    Some(o) => s += o,
                    None => return false,
                }
            }
            if self.exec(text, s, caps) {
                return true;
            }
            if s >= text.len() {
                return false;
            }
            s += text[s..].chars().next().map_or(1, char::len_utf8);
        }
    }

    pub fn is_match(&self, text: &str) -> bool {
        let mut caps = vec![NONE; 2 * (self.groups + 1)];
        self.search(text, 0, &mut caps)
    }

    fn captures_at<'t>(&self, text: &'t str, from: usize) -> Option<Captures<'t>> {
        let mut caps = vec![NONE; 2 * (self.groups + 1)];
        self.search(text, from, &mut caps).then_some(Captures { text, caps })
    }

    pub fn captures<'t>(&self, text: &'t str) -> Option<Captures<'t>> {
        self.captures_at(text, 0)
    }

    pub fn find<'t>(&self, text: &'t str) -> Option<Match<'t>> {
        self.captures(text).and_then(|c| c.get(0))
    }

    pub fn captures_iter<'r, 't>(&'r self, text: &'t str) -> CapturesIter<'r, 't> {
        CapturesIter { re: self, text, at: 0, done: false }
    }

    pub fn find_iter<'r, 't>(&'r self, text: &'t str) -> impl Iterator<Item = Match<'t>> + 'r
    where
        't: 'r,
    {
        self.captures_iter(text).filter_map(|c| c.get(0))
    }

    pub fn replace_all<'t, R: Replacer>(&self, text: &'t str, mut rep: R) -> Cow<'t, str> {
        let mut out = String::new();
        let mut last = 0;
        let mut any = false;
        for c in self.captures_iter(text) {
            let m = c.get(0).expect("whole match");
            any = true;
            out.push_str(&text[last..m.start()]);
            rep.apply(&c, &mut out);
            last = m.end();
        }
        if !any {
            return Cow::Borrowed(text);
        }
        out.push_str(&text[last..]);
        Cow::Owned(out)
    }

    pub fn replace<'t, R: Replacer>(&self, text: &'t str, mut rep: R) -> Cow<'t, str> {
        match self.captures(text) {
            None => Cow::Borrowed(text),
            Some(c) => {
                let m = c.get(0).expect("whole match");
                let mut out = String::from(&text[..m.start()]);
                rep.apply(&c, &mut out);
                out.push_str(&text[m.end()..]);
                Cow::Owned(out)
            }
        }
    }

    pub fn split<'t>(&self, text: &'t str) -> impl Iterator<Item = &'t str> {
        let mut parts = vec![];
        let mut last = 0;
        for m in self.find_iter(text) {
            parts.push(&text[last..m.start()]);
            last = m.end();
        }
        parts.push(&text[last..]);
        parts.into_iter()
    }
}

pub trait Replacer {
    fn apply(&mut self, caps: &Captures, out: &mut String);
}
impl Replacer for &str {
    fn apply(&mut self, _: &Captures, out: &mut String) {
        out.push_str(self);
    }
}
impl<F: FnMut(&Captures) -> String> Replacer for F {
    fn apply(&mut self, caps: &Captures, out: &mut String) {
        out.push_str(&self(caps));
    }
}

#[derive(Clone, Copy)]
pub struct Match<'t> {
    text: &'t str,
    start: usize,
    end: usize,
}
impl<'t> Match<'t> {
    pub fn start(&self) -> usize {
        self.start
    }
    pub fn end(&self) -> usize {
        self.end
    }
    pub fn as_str(&self) -> &'t str {
        &self.text[self.start..self.end]
    }
}

pub struct Captures<'t> {
    text: &'t str,
    caps: Vec<usize>,
}
impl<'t> Captures<'t> {
    pub fn get(&self, i: usize) -> Option<Match<'t>> {
        let (s, e) = (*self.caps.get(2 * i)?, *self.caps.get(2 * i + 1)?);
        (s != NONE && e != NONE).then_some(Match { text: self.text, start: s, end: e })
    }
}
impl Index<usize> for Captures<'_> {
    type Output = str;
    fn index(&self, i: usize) -> &str {
        let (s, e) = (self.caps[2 * i], self.caps[2 * i + 1]);
        assert!(s != NONE && e != NONE, "capture group {i} did not take part in the match");
        &self.text[s..e]
    }
}

pub struct CapturesIter<'r, 't> {
    re: &'r Regex,
    text: &'t str,
    at: usize,
    done: bool,
}
impl<'t> Iterator for CapturesIter<'_, 't> {
    type Item = Captures<'t>;
    fn next(&mut self) -> Option<Captures<'t>> {
        if self.done || self.at > self.text.len() {
            return None;
        }
        let c = self.re.captures_at(self.text, self.at)?;
        let m = c.get(0)?;
        // An empty match steps one char on, so the scan always ends.
        self.at = if m.end() == m.start() { m.end() + self.text[m.end()..].chars().next().map_or(1, char::len_utf8) } else { m.end() };
        if m.end() == m.start() && m.end() >= self.text.len() {
            self.done = true;
        }
        Some(c)
    }
}

pub struct RegexSet(Vec<Regex>);
impl RegexSet {
    pub fn new<I, S>(patterns: I) -> Result<RegexSet, String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        patterns.into_iter().map(|p| Regex::new(p.as_ref())).collect::<Result<_, _>>().map(RegexSet)
    }
    pub fn is_match(&self, text: &str) -> bool {
        self.0.iter().any(|r| r.is_match(text))
    }
    /// Indexes of the patterns that match, ascending.
    pub fn matches(&self, text: &str) -> Vec<usize> {
        self.0.iter().enumerate().filter(|(_, r)| r.is_match(text)).map(|(i, _)| i).collect()
    }
}

pub fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if "\\.+*?()|[]{}^$#&-~".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(p: &str) -> Regex {
        Regex::new(p).unwrap_or_else(|e| panic!("{p}: {e}"))
    }
    fn all(p: &str, t: &str) -> Vec<String> {
        r(p).find_iter(t).map(|m| m.as_str().to_string()).collect()
    }

    #[test]
    fn literals_classes_quantifiers_and_lazy() {
        assert_eq!(all(r"a+b", "aab ab b"), ["aab", "ab"]);
        assert_eq!(all(r"[A-Z][a-z]{2,3}", "Hello Hi Wor World"), ["Hell", "Wor", "Worl"]);
        assert_eq!(all(r"<.+?>", "<a><b>"), ["<a>", "<b>"]);
        assert_eq!(all(r"<.+>", "<a><b>"), ["<a><b>"]);
        assert_eq!(all(r"[^\s'']+", "ab 'cd' ef"), ["ab", "cd", "ef"]);
        assert_eq!(all(r"[\w./\\-]+", r"a/b.c\d-e f"), [r"a/b.c\d-e", "f"]);
        assert_eq!(all(r"x{2}|y{1,}", "xxx yy"), ["xx", "yy"]);
        assert_eq!(all(r"a{,2}", "a{,2}"), ["a{,2}"], "an invalid brace is a literal");
    }

    #[test]
    fn groups_alternation_flags_and_anchors() {
        let c = r(r"^(?:from)\s+(\.*)([\w.]*)\s+import\s+(.+)$").captures("from ..a.b import x, y").unwrap();
        assert_eq!((&c[1], &c[2], &c[3]), ("..", "a.b", "x, y"));
        assert!(r("(?i)hello").is_match("say HeLLo"));
        assert!(!r("hello").is_match("say HeLLo"));
        assert_eq!(all(r"(?m)^\w+$", "ab\ncd\n"), ["ab", "cd"]);
        assert_eq!(all(r"(?s)a.b", "a\nb"), ["a\nb"]);
        assert!(!r("a.b").is_match("a\nb"));
        assert_eq!(all(r"\bcat\b", "cat concat cat."), ["cat", "cat"]);
        assert_eq!(r(r"^(#{1,4})\s+(.+)").captures("## T x").map(|c| (c[1].len(), c[2].to_string())), Some((2, "T x".into())));
        assert_eq!(all(r"(?:TODO|FIXME)", "TODO FIXME"), ["TODO", "FIXME"]);
    }

    #[test]
    fn unicode_replace_split_set_and_escape() {
        assert_eq!(r("é+").find("aéé!").map(|m| (m.start(), m.end())), Some((1, 5)));
        assert_eq!(r("\\s+").replace_all("a  b\n c", " "), "a b c");
        assert_eq!(r("(a)(b)").replace_all("ab ab", |c: &Captures| format!("{}{}", &c[2], &c[1])), "ba ba");
        assert_eq!(r(r"\n\s*\n").split("a\n\nb\n \nc").collect::<Vec<_>>(), ["a", "b", "c"]);
        let set = RegexSet::new(["(?i)cat", "dog", "bird"]).unwrap();
        assert_eq!(set.matches("a CAT and a bird"), vec![0, 2]);
        assert!(r(&escape("a.b(c)")).is_match("a.b(c)") && !r(&escape("a.b")).is_match("axb"));
        assert!(Regex::new("(").is_err() && Regex::new("*a").is_err() && Regex::new("[a").is_err());
        // Case folding reaches classes too.
        assert!(r("(?i)[a-c]+").is_match("ABC"));
    }

    #[test]
    fn long_lines_do_not_overflow_the_stack() {
        let text = "x".repeat(2_000_000);
        assert_eq!(r("x*").find(&text).map(|m| m.end()), Some(2_000_000));
        assert!(!r("x*y").is_match(&text[..2_000]));
    }
}
