// Evaluates the Python-style conditions in the exercise definitions, such as
// "angle > 50 and angle <= 150" or "abs(left_hip_y - right_hip_y) > 30",
// without eval(). Supports: numbers, names, True/False, + - * / %, comparisons
// (chained like Python: 90 < angle <= 150), and/or/not, parentheses, and the
// functions abs, min, max. A name that isn't in the context throws, as in
// Python, and the caller treats that condition as false.

const FUNCTIONS = { abs: Math.abs, min: Math.min, max: Math.max };
const COMPARE = {
    '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b,
    '>=': (a, b) => a >= b, '==': (a, b) => a === b, '!=': (a, b) => a !== b,
};
const ARITH = {
    '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b,
    '/': (a, b) => a / b, '%': (a, b) => ((a % b) + b) % b, // Python's modulo sign
};

function tokenize(src) {
    const tokens = [];
    const re = /\s*(?:(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+)|([A-Za-z_][A-Za-z0-9_]*)|(<=|>=|==|!=|[<>+\-*/%(),]))/y;
    let pos = 0;
    while (pos < src.length) {
        if (/^\s*$/.test(src.slice(pos))) break;
        re.lastIndex = pos;
        const m = re.exec(src);
        if (!m) throw new SyntaxError(`Unexpected character in condition "${src}" at ${pos}`);
        pos = re.lastIndex;
        if (m[1] !== undefined) tokens.push({ type: 'num', value: parseFloat(m[1]) });
        else if (m[2] !== undefined) tokens.push({ type: 'name', value: m[2] });
        else tokens.push({ type: 'op', value: m[3] });
    }
    return tokens;
}

// Recursive-descent parser producing a function (context) => value
function parse(src) {
    const tokens = tokenize(src);
    let i = 0;
    const peek = () => tokens[i];
    const isOp = (v) => tokens[i] && tokens[i].type === 'op' && tokens[i].value === v;
    const isWord = (v) => tokens[i] && tokens[i].type === 'name' && tokens[i].value === v;
    const expect = (v) => {
        if (!isOp(v)) throw new SyntaxError(`Expected "${v}" in condition "${src}"`);
        i++;
    };

    function orExpr() {
        let left = andExpr();
        while (isWord('or')) {
            i++;
            const a = left, b = andExpr();
            left = (c) => a(c) || b(c);
        }
        return left;
    }
    function andExpr() {
        let left = notExpr();
        while (isWord('and')) {
            i++;
            const a = left, b = notExpr();
            left = (c) => a(c) && b(c);
        }
        return left;
    }
    function notExpr() {
        if (isWord('not')) {
            i++;
            const a = notExpr();
            return (c) => !a(c);
        }
        return comparison();
    }
    function comparison() {
        const first = additive();
        const ops = [], operands = [];
        while (peek() && peek().type === 'op' && COMPARE[peek().value]) {
            ops.push(COMPARE[tokens[i++].value]);
            operands.push(additive());
        }
        if (!ops.length) return first;
        return (c) => {
            let left = first(c);
            for (let k = 0; k < ops.length; k++) {
                const right = operands[k](c);
                if (!ops[k](left, right)) return false;
                left = right;
            }
            return true;
        };
    }
    function additive() {
        let left = multiplicative();
        while (isOp('+') || isOp('-')) {
            const op = ARITH[tokens[i++].value], a = left, b = multiplicative();
            left = (c) => op(a(c), b(c));
        }
        return left;
    }
    function multiplicative() {
        let left = unary();
        while (isOp('*') || isOp('/') || isOp('%')) {
            const op = ARITH[tokens[i++].value], a = left, b = unary();
            left = (c) => op(a(c), b(c));
        }
        return left;
    }
    function unary() {
        if (isOp('-')) { i++; const a = unary(); return (c) => -a(c); }
        if (isOp('+')) { i++; return unary(); }
        return atom();
    }
    function atom() {
        const tok = tokens[i];
        if (!tok) throw new SyntaxError(`Unexpected end of condition "${src}"`);
        if (tok.type === 'num') { i++; return () => tok.value; }
        if (isOp('(')) { i++; const e = orExpr(); expect(')'); return e; }
        if (tok.type === 'name') {
            i++;
            if (tok.value === 'True') return () => true;
            if (tok.value === 'False') return () => false;
            if (isOp('(')) {
                const fn = FUNCTIONS[tok.value];
                if (!fn) throw new SyntaxError(`Unknown function "${tok.value}" in condition "${src}"`);
                i++;
                const args = [];
                if (!isOp(')')) {
                    args.push(orExpr());
                    while (isOp(',')) { i++; args.push(orExpr()); }
                }
                expect(')');
                return (c) => fn(...args.map((a) => a(c)));
            }
            const name = tok.value;
            return (c) => {
                if (!(name in c)) throw new ReferenceError(`name '${name}' is not defined`);
                return c[name];
            };
        }
        throw new SyntaxError(`Unexpected "${tok.value}" in condition "${src}"`);
    }

    const fn = orExpr();
    if (i < tokens.length) throw new SyntaxError(`Unexpected "${tokens[i].value}" in condition "${src}"`);
    return fn;
}

const cache = new Map();

/** Evaluate a condition string against a context object. Throws on unknown names. */
export function evaluate(condition, context) {
    let fn = cache.get(condition);
    if (!fn) {
        fn = parse(String(condition));
        cache.set(condition, fn);
    }
    return fn(context);
}
