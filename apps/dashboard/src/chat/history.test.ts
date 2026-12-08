import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadConversations,
  saveConversations,
  titleFrom,
  type Conversation,
} from './history.js';

const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, value),
});

const conversation = (id: string, updatedAt: number): Conversation => ({
  id,
  title: id,
  model: 'm',
  messages: [],
  updatedAt,
});

describe('playground history', () => {
  beforeEach(() => store.clear());
  it('keeps each user separate and newest first', () => {
    saveConversations('u1', [conversation('a', 1), conversation('b', 2)]);
    expect(loadConversations('u1').map((c) => c.id)).toEqual(['b', 'a']);
    expect(loadConversations('u2')).toEqual([]);
  });
  it('drops the oldest past the limit', () => {
    const many = Array.from({ length: 60 }, (_, i) => conversation(`c${i}`, i));
    expect(saveConversations('u1', many)).toHaveLength(50);
    expect(loadConversations('u1').at(-1)?.id).toBe('c10');
  });
  it('survives corrupt storage', () => {
    store.set('vane-chat:u1', '{not json');
    expect(loadConversations('u1')).toEqual([]);
    store.set('vane-chat:u1', '[{"id":1},null,{"id":"ok","messages":[]}]');
    expect(loadConversations('u1').map((c) => c.id)).toEqual(['ok']);
  });
  it('titles a chat from its first line', () => {
    expect(titleFrom('  Hello there\nmore')).toBe('Hello there');
    expect(titleFrom('x'.repeat(60))).toHaveLength(48);
    expect(titleFrom('   ')).toBe('New chat');
  });
});
