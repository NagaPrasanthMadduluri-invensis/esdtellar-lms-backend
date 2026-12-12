import { decodeDataString, findCalls, objectLiteralAfter, scanStringLiteral } from './js-literal';

describe('strict JS literal scanning (no package code runs)', () => {
  it('decodes string literals by the JS escape rules', () => {
    expect(scanStringLiteral(`'it\\'s \\u00e9\\x41\\n\\\\'`, 0)?.value).toBe("it's éA\n\\");
    expect(scanStringLiteral(`"a\\u{1F600}b"`, 0)?.value).toBe('a😀b');
    expect(scanStringLiteral('`plain`', 0)?.value).toBe('plain');
    expect(scanStringLiteral('`x ${evil()}`', 0)).toBeNull();
    expect(scanStringLiteral("'unterminated", 0)).toBeNull();
    expect(scanStringLiteral("'bad \\u00zz'", 0)).toBeNull();
    expect(scanStringLiteral('notastring', 0)).toBeNull();
  });

  it('finds calls by name and refuses anything that is not a literal', () => {
    const src = `window.__jsonp && __jsonp("id", 'data'); /* __jsonp('no' */ x.globalProvideData('slide', someVar); y__jsonp('nope');`;
    expect(findCalls(src, '__jsonp')).toEqual([['id', 'data'], ['no']]);
    expect(findCalls(src, 'globalProvideData')).toEqual([['slide', null]]);
    expect(findCalls('globalProvideData("data", JSON.stringify({a: 1}))', 'globalProvideData')).toEqual([['data', null]]);
    expect(findCalls('deserialize(atob(x))', 'deserialize')).toEqual([[null]]);
  });

  it('cuts out a brace-balanced object literal, strings and comments respected', () => {
    const src = 'var H5PIntegration = {"a": "}", "b": [1, {"c": "{"}] /* } */}; more()';
    expect(JSON.parse(objectLiteralAfter(src, /H5PIntegration\s*=\s*/)!)).toEqual({ a: '}', b: [1, { c: '{' }] });
    expect(objectLiteralAfter('H5PIntegration = build();', /H5PIntegration\s*=\s*/)).toBeNull();
  });

  it('decodes JSON, base64 JSON and base64 URI-encoded JSON; anything else is null', () => {
    const obj = { a: 'café' };
    expect(decodeDataString(JSON.stringify(obj))).toEqual(obj);
    expect(decodeDataString(Buffer.from(JSON.stringify(obj)).toString('base64'))).toEqual(obj);
    expect(decodeDataString(Buffer.from(encodeURIComponent(JSON.stringify(obj))).toString('base64'))).toEqual(obj);
    expect(decodeDataString('alert(1)')).toBeNull();
    expect(decodeDataString('{broken')).toBeNull();
  });
});
