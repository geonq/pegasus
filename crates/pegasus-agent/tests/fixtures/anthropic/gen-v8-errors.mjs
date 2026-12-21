import { writeFileSync } from "node:fs";
const inputs = [
  "",
  " ",
  "{",
  "[",
  '{"a"',
  '{"a":',
  '{"a":1',
  '{"a":1,',
  '{"a":1,}',
  "[1,]",
  "[1 2]",
  "{a:1}",
  "{'a':1}",
  "not json",
  "{not json",
  "tru",
  "trux",
  "nul",
  "nulL",
  "01",
  "-",
  "-a",
  "1.",
  "1.e5",
  "1e",
  "1e+",
  '"abc',
  '"a\\',
  '"a\\x"',
  '"a\\u12G4"',
  '"a\nb"',
  '{"command": "unterminated',
  '{"a":1} x',
  '{"a":1}}',
  "[1,2]]",
  '{"a" 1}',
  '{"a":1 "b":2}',
  "{,}",
  "}",
  "]",
  ":",
  ",",
  "undefined",
  "NaN",
  "Infinity",
  '{"abcdefghijklmnopqrstuvwxyz": x}',
  '{"abcdefghijklmnopqrstuvwxyz": 1, "b": x1}',
  '{"a":"é😀" x',
  '["é😀", ?]',
  '{"k":1}\n{"k":2}',
  '{"a":\n  tru}',
  "[1,\r\n 2,, 3]",
  "123abc",
  '{"a": 0123}',
  "\u00a0{}",
  '{"a":1,"b":[1,2,}',
];
const out = inputs.map((input) => {
  try {
    JSON.parse(input);
    return { input, message: null };
  } catch (e) {
    return { input, message: e.message };
  }
});
writeFileSync("v8-json-errors.json", JSON.stringify(out, null, 1) + "\n");
for (const o of out) console.log(JSON.stringify(o.input), "=>", o.message);
