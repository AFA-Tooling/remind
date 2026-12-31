import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const window = {};
vm.runInNewContext(readFileSync(new URL('../../public/people-list.js', import.meta.url), 'utf8'), { window });
const read = (text, options) => JSON.parse(JSON.stringify(window.PeopleList.read(text, options)));
const pairs = (text, options) => read(text, options).people.map(p => [p.name, p.email]);

test('a CSV’s email and name columns are used, in any order, and others ignored', () => {
  assert.deepEqual(pairs('SID,Email Address,Name\r\n1,Ana@B.edu,"Lee, Ana"\r\n2,bo@b.edu,Bo O"Neil\r\n'), [['Ana Lee', 'ana@b.edu'], ['Bo O Neil', 'bo@b.edu']]);
  assert.deepEqual(pairs('\uFEFFFirst Name,Last Name,Email\nJosé,Díaz,jose@b.edu'), [['José Díaz', 'jose@b.edu']]);
  assert.deepEqual(pairs('name\temail\nAna\tana@b.edu'), [['Ana', 'ana@b.edu']]);
});

test('a Gradescope roster’s staff are left out of the students', () => {
  const csv = 'First Name,Last Name,SID,Email,Role\nAna,Lee,1,ana@b.edu,Student\nTia,Ta,2,tia@b.edu,TA\n';
  const students = read(csv, { studentsOnly: true });
  assert.deepEqual(students.people.map(p => p.email), ['ana@b.edu']);
  assert.deepEqual(students.skipped.map(s => s.reason), ['Role: TA']);
  assert.equal(read(csv).people.length, 2);
});

test('pasted lines can be written in any of the usual ways', () => {
  assert.deepEqual(pairs('Ana Lee, ana@b.edu\nBo Kim <bo@b.edu>\ncy@b.edu, Cy Day\ndee@b.edu\n"Eve Fox" <eve@b.edu>;\nFox, Gil <gil@b.edu>'), [
    ['Ana Lee', 'ana@b.edu'], ['Bo Kim', 'bo@b.edu'], ['Cy Day', 'cy@b.edu'], ['', 'dee@b.edu'], ['Eve Fox', 'eve@b.edu'], ['Gil Fox', 'gil@b.edu'],
  ]);
  assert.deepEqual(pairs('ana@b.edu, bo@b.edu; cy@b.edu dee@b.edu'), [['', 'ana@b.edu'], ['', 'bo@b.edu'], ['', 'cy@b.edu'], ['', 'dee@b.edu']]);
  assert.deepEqual(pairs('Ana Lee <ana@b.edu>, Bo Kim <bo@b.edu>'), [['Ana Lee', 'ana@b.edu'], ['Bo Kim', 'bo@b.edu']]);
});

test('each email counts once, and lines without one are reported', () => {
  const result = read('Ana, ana@b.edu\nANA@b.edu\nBo Kim\nx@y');
  assert.deepEqual(result.people, [{ name: 'Ana', email: 'ana@b.edu' }]);
  assert.deepEqual(result.skipped.map(s => s.text), ['Bo Kim', 'x@y']);
  assert.deepEqual(read(''), { people: [], skipped: [] });
});

test('the result says who was refused as a co-instructor', () => {
  const { addedMessage } = window.PeopleList;
  assert.equal(addedMessage({ added: 3, already: 1 }), 'Added 3. 1 was already there.');
  assert.equal(addedMessage({ added: 1, already: 0, not_on_list: ['x@b.edu'] }), 'Added 1. Not added, because they aren’t approved as instructors on AutoRemind: x@b.edu.');
});

test('the result says what happened to the emails', () => {
  const { addedMessage } = window.PeopleList;
  assert.equal(addedMessage({ added: 2, already: 0, emailed: 2 }), 'Added 2. Emailed 2.');
  assert.equal(addedMessage({ added: 1, already: 0, emailed: 0, not_emailed: ['x@b.edu'] }),
    'Added 1. AutoRemind couldn’t email x@b.edu, so please let them know yourself.');
  assert.match(addedMessage({ added: 60, already: 0, emailed: 0, too_many_to_email: true }), /No emails were sent, because more than 50/);
});
