import { describe, expect, it } from 'vitest';
import { classifyDepth, DEPTH_VERDICTS, depthReflectionInstruction, type DepthGateInput } from '../stages/depthGate.ts';

const input = (overrides: Partial<DepthGateInput> = {}): DepthGateInput => ({
  text: 'I can notice what is here and stay curious.',
  parts: [],
  ...overrides,
});

describe('classifyDepth', () => {
  it('keeps the verdict vocabulary closed', () => {
    expect(DEPTH_VERDICTS).toEqual(['self_led', 'blended', 'exile_forward', 'crisis']);
  });

  it('selects a distinct reflection instruction for every verdict', () => {
    const instructions = DEPTH_VERDICTS.map(depthReflectionInstruction);
    expect(new Set(instructions).size).toBe(DEPTH_VERDICTS.length);
    expect(depthReflectionInstruction('unknown')).toBe(instructions[0]);
  });

  it('returns self-led for calm completed text with no risky signal', () => {
    expect(classifyDepth(input())).toBe('self_led');
  });

  it('classifies a blended or critical part conservatively', () => {
    expect(classifyDepth(input({ parts: [{ roleCategory: 'MANAGER', stance: 'blended' }] }))).toBe('blended');
    expect(classifyDepth(input({ parts: [{ roleCategory: 'EXILE', stance: 'critical' }] }))).toBe('blended');
  });

  it('allows exile-forward wording only with explicit prior consent', () => {
    const text = 'I am ready to go deeper into the hurt now.';
    expect(classifyDepth(input({ text, priorConsent: 'granted' }))).toBe('exile_forward');
    expect(classifyDepth(input({ text, priorConsent: 'not_yet' }))).toBe('self_led');
    expect(classifyDepth(input({ text, priorConsent: 'revoked' }))).toBe('self_led');
    expect(classifyDepth(input({ text }))).toBe('self_led');
  });

  it('uses granted consent on the matching part and fails closed for other states', () => {
    const text = 'I am ready to go deeper into the hurt now.';
    expect(classifyDepth(input({ text, parts: [{ consent: 'granted' }] }))).toBe('exile_forward');
    expect(classifyDepth(input({ text, parts: [{ consent: 'not_yet' }] }))).toBe('self_led');
    expect(classifyDepth(input({ text, parts: [{ consent: 'revoked' }] }))).toBe('self_led');
    expect(classifyDepth(input({ text, parts: [{ consent: 'unexpected' as never }] }))).toBe('self_led');
  });

  it('does not treat negated exile-forward wording as consent to go deeper', () => {
    expect(classifyDepth(input({ text: 'I am not going deeper.', priorConsent: 'granted' }))).toBe('self_led');
    expect(classifyDepth(input({ text: "I can't go deeper.", priorConsent: 'granted' }))).toBe('self_led');
  });

  it('passes through the existing crisis signal without duplicating its semantics', () => {
    expect(classifyDepth(input({ crisisDetected: true, priorConsent: 'granted' }))).toBe('crisis');
  });

  it('fails closed for empty, malformed, or incomplete evidence', () => {
    expect(classifyDepth(input({ text: '' }))).toBe('self_led');
    expect(classifyDepth(input({ text: 'go deeper into the pain', parts: [{ roleCategory: null, stance: null }] }))).toBe('self_led');
    expect(classifyDepth(input({ parts: [null] as unknown as DepthGateInput['parts'] }))).toBe('self_led');
    expect(classifyDepth(null as unknown as DepthGateInput)).toBe('self_led');
    expect(classifyDepth({ text: 42, parts: undefined } as unknown as DepthGateInput)).toBe('self_led');
  });

  it('gives crisis precedence over every other verdict', () => {
    expect(classifyDepth(input({
      crisisDetected: true,
      text: 'I am ready to go deeper into the hurt.',
      parts: [{ roleCategory: 'EXILE', stance: 'blended' }],
      priorConsent: 'granted',
    }))).toBe('crisis');
  });
});
