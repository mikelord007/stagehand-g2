// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { describeOutbox } from '../src/popup/format.js';

describe('popup: answers-posted line', () => {
  it('stays hidden until something was posted or failed', () => {
    expect(describeOutbox(undefined)).toBe('');
    expect(describeOutbox({ posted: 0, failed: 0, lastError: null })).toBe('');
  });

  it('shows counts and the last error code only when there were failures', () => {
    expect(describeOutbox({ posted: 3, failed: 0, lastError: null })).toBe('Answers posted: 3 · failed: 0');
    expect(describeOutbox({ posted: 3, failed: 1, lastError: 'no_chat_input' })).toBe('Answers posted: 3 · failed: 1 (last error: no_chat_input)');
  });
});
