import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { humanCheckWidget, installedHumanCheckId, noopLogger } from '@drobek/core';
import { defineModule, type AnyModule } from './contract.js';
import { HUMAN_CHECK_SLOT, defineHumanCheck, installModuleHumanCheck, selectHumanCheck } from './human-check-slot.js';
import { checkModuleSet, collectContributions, validateModule } from './registry.js';

const check = (over: Record<string, unknown> = {}) =>
  defineHumanCheck({
    id: 'probe',
    label: 'Probe',
    secrets: ['PROBE_SECRET'],
    publicEnv: ['PROBE_SITE'],
    widget: (env) => ({ scriptSrc: 'https://check.example.com/api.js', className: 'probe', attributes: { 'data-sitekey': env.PROBE_SITE! }, tokenField: 'probe-token' }),
    verify: async () => true,
    ...over,
  });

function checkModule(name: string, value: unknown): AnyModule {
  return defineModule({
    name,
    version: '1.0.0',
    configSchema: z.object({}),
    configDefaults: {},
    contributes: { [HUMAN_CHECK_SLOT]: value },
  });
}

const ENV = { HUMAN_CHECK: 'probe', PROBE_SECRET: 'probe_secret_0123456789', PROBE_SITE: 'site-1' };

afterEach(() => installModuleHumanCheck([], {}));

describe('login.check slot', () => {
  it('core hosts it: an operator-only check module loads without a skill or host module', () => {
    const mods = checkModuleSet([checkModule('probecheck', check())], { NODE_ENV: 'test' }, noopLogger);
    expect(collectContributions(mods).get(HUMAN_CHECK_SLOT)).toHaveLength(1);
  });

  it('HUMAN_CHECK selects and installs the check into @drobek/core', () => {
    installModuleHumanCheck([checkModule('probecheck', check())], ENV, noopLogger);
    expect(installedHumanCheckId()).toBe('probe');
    expect(humanCheckWidget()?.attributes).toEqual({ 'data-sitekey': 'site-1' });
  });

  it('unset HUMAN_CHECK installs nothing', () => {
    expect(selectHumanCheck([checkModule('probecheck', check())], {})).toBeNull();
    expect(installModuleHumanCheck([checkModule('probecheck', check())], {})).toBeNull();
    expect(installedHumanCheckId()).toBeNull();
  });

  it('refuses an unknown id and a missing env var without echoing values', () => {
    expect(() => selectHumanCheck([checkModule('probecheck', check())], { ...ENV, HUMAN_CHECK: 'other' })).toThrow(/available: probe/);
    expect(() => selectHumanCheck([checkModule('probecheck', check())], { HUMAN_CHECK: 'probe', PROBE_SECRET: 'x' })).toThrow(/needs PROBE_SITE/);
  });

  it('refuses a contribution that fails the schema, and a module named login', () => {
    expect(() => collectContributions([checkModule('probecheck', check({ verify: 'nope' }))])).toThrow(/verify must be a function/);
    expect(() => validateModule(checkModule('login', check()))).toThrow(/reserved/);
  });
});
