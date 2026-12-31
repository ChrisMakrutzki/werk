import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { entrySubject, isIssue, isRoutine, parseSubject, subjectKey, subjectLabel, subjectPath, subjectSlug } from '../src/subject.js';

describe('parseSubject', () => {
  it('reads an issue as parseIssueRef does', () => {
    for (const raw of ['12', '#12', 'W-12', 'w-12']) assert.deepEqual(parseSubject(raw), { issue: 12 }, raw);
  });
  it('reads a routine', () => {
    assert.deepEqual(parseSubject('routine:deps'), { routine: 'deps' });
    assert.deepEqual(parseSubject('routine:a-1'), { routine: 'a-1' });
    assert.deepEqual(parseSubject(`routine:${'a'.repeat(64)}`), { routine: 'a'.repeat(64) });
  });
  it('rejects anything else, and a routine name that could leave its folder', () => {
    for (const raw of ['routine:', 'routine:../x', 'routine:A', 'routine:a_b', 'routine:-a', 'routine:a/b', 'routine:a b', `routine:${'a'.repeat(65)}`, '0', 'x', '', 'routine', 'Routine:deps']) assert.equal(parseSubject(raw), null, raw);
  });
});

describe('subjectKey', () => {
  it('is the number or routine:<name>', () => {
    assert.equal(subjectKey({ issue: 12 }), '12');
    assert.equal(subjectKey({ routine: 'deps' }), 'routine:deps');
  });
  it('parses back', () => {
    for (const s of [{ issue: 3 }, { routine: 'deps' }]) assert.deepEqual(parseSubject(subjectKey(s)), s);
  });
});

describe('subjectLabel', () => {
  it('shows an issue as its source does, and a routine by name', () => {
    assert.equal(subjectLabel({ issue: 12 }, { kind: 'github-project' }), '#12');
    assert.equal(subjectLabel({ issue: 12 }, { kind: 'files' }), 'W-12');
    assert.equal(subjectLabel({ routine: 'deps' }, { kind: 'github-project' }), 'routine deps');
    assert.equal(subjectLabel({ routine: 'deps' }, { kind: 'files' }), 'routine deps');
  });
});

describe('guards, paths and entries', () => {
  it('narrows', () => {
    assert.ok(isIssue({ issue: 1 }) && !isRoutine({ issue: 1 }));
    assert.ok(isRoutine({ routine: 'a' }) && !isIssue({ routine: 'a' }));
  });
  it('names the folder and the container segment', () => {
    assert.equal(subjectPath({ issue: 12 }), '12');
    assert.equal(subjectPath({ routine: 'deps' }), 'routines/deps');
    assert.equal(subjectSlug({ issue: 12 }), '12');
    assert.equal(subjectSlug({ routine: 'deps' }), 'routine-deps');
  });
  it('takes the subject of a journal entry', () => {
    assert.deepEqual(entrySubject({ issue: 4 }), { issue: 4 });
    assert.deepEqual(entrySubject({ routine: 'deps' }), { routine: 'deps' });
  });
});
