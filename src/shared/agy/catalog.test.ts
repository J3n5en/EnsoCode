import { describe, expect, it } from 'vitest';
import {
  classifyAuthProbe,
  modelsFromSessionResult,
  modelToSet,
  nearestThinking,
  offeredAgyModels,
  parseAgyAuthStatus,
  parseAgyModels,
  sameAgyAuth,
} from './catalog';

const session = {
  sessionId: 's1',
  models: {
    availableModels: [
      { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
      { modelId: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
      { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
      { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
      { modelId: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)' },
      { modelId: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)' },
    ],
  },
  configOptions: [
    {
      id: 'model',
      type: 'select',
      currentValue: 'gemini-4-hydrogen',
      options: [
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
      ],
    },
    {
      id: 'thought_level',
      category: 'thought_level',
      type: 'select',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
      ],
    },
  ],
};

describe('agy catalog', () => {
  it('classifies the probe without returning account data', () => {
    expect(classifyAuthProbe({ found: false })).toEqual({ status: 'not-installed' });
    expect(classifyAuthProbe({ found: true, version: '1.4.0' })).toEqual({
      status: 'too-old',
      version: '1.4.0',
    });
    expect(
      classifyAuthProbe({ found: true, version: '1.5.18', sessionId: 's1', result: session })
    ).toEqual({
      status: 'signed-in',
      version: '1.5.18',
      models: [
        {
          id: 'gemini-4-hydrogen',
          name: 'Gemini 4 Hydrogen',
          thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
        },
        {
          id: 'gemini-3.8-flash',
          name: 'Gemini 3.8 Flash',
          thinkingLevels: ['low', 'high'],
        },
      ],
    });
    expect(
      classifyAuthProbe({ found: true, version: '1.5.18', errorCode: -32000, errorMessage: 'nope' })
    ).toEqual({ status: 'signed-out', version: '1.5.18' });
    expect(
      classifyAuthProbe({
        found: true,
        version: '1.5.18',
        errorCode: -32603,
        errorMessage: 'No browser is available here for login',
      })
    ).toEqual({ status: 'signed-out', version: '1.5.18' });
    expect(
      classifyAuthProbe({
        found: true,
        version: '1.5.18',
        errorCode: -32099,
        errorMessage: 'connection closed',
      })
    ).toEqual({ status: 'unknown' });
    expect(
      classifyAuthProbe({
        found: true,
        version: '1.5.18',
        errorCode: -32000,
        errorMessage: 'connection closed\n\nagy stderr:\npanic',
      })
    ).toEqual({ status: 'unknown' });
    expect(classifyAuthProbe({ found: true, version: '1.5.18', timedOut: true })).toEqual({
      status: 'unknown',
    });
  });

  it('does not set the default model, and maps thinking to the nearest offered value', () => {
    expect(modelToSet('default', modelsFromSessionResult(session))).toBeUndefined();
    expect(modelToSet('agy-cli/default', modelsFromSessionResult(session))).toBeUndefined();
    expect(modelToSet('gemini-3.8-flash', modelsFromSessionResult(session))).toBe(
      'gemini-3.8-flash'
    );
    expect(nearestThinking('off', ['low', 'medium', 'high', 'xhigh'])).toBe('low');
    expect(nearestThinking('max', ['low', 'medium', 'high', 'xhigh'])).toBe('xhigh');
    expect(nearestThinking('medium', ['low', 'medium', 'high', 'xhigh'])).toBe('medium');
    // 等距时向高档倾斜（与 agy-tui efforts.mjs / pi clampThinkingLevel 对齐）
    expect(nearestThinking('medium', ['low', 'high'])).toBe('high');
  });
});

describe('parseAgyAuthStatus', () => {
  it('keeps a well-formed status and drops anything else to unknown', () => {
    expect(
      parseAgyAuthStatus({
        status: 'signed-in',
        version: '1.5.18',
        models: [{ id: 'm', name: 'M' }, { id: '' }, 3],
      })
    ).toEqual({ status: 'signed-in', version: '1.5.18', models: [{ id: 'm', name: 'M' }] });
    expect(parseAgyAuthStatus({ status: 'signed-out', version: '1.5.18' })).toEqual({
      status: 'signed-out',
      version: '1.5.18',
    });
    expect(parseAgyAuthStatus({ status: 'not-installed' })).toEqual({ status: 'not-installed' });
    for (const bad of [
      null,
      undefined,
      'signed-in',
      {},
      { status: 'signed-in' },
      { status: 'x' },
    ]) {
      expect(parseAgyAuthStatus(bad)).toEqual({ status: 'unknown' });
    }
  });
});

describe('parseAgyModels', () => {
  it('keeps well-formed entries and treats any other shape as an empty list', () => {
    expect(
      parseAgyModels([
        { id: 'm', name: 'M', thinkingLevels: ['low', 'high', 'xhigh', 'bogus'] },
        { id: 'n' },
        { id: '' },
        3,
        null,
      ])
    ).toEqual([
      { id: 'm', name: 'M', thinkingLevels: ['low', 'high', 'xhigh'] },
      { id: 'n', name: 'n' },
    ]);
    for (const bad of [null, undefined, 'm', {}, { models: [] }, 7]) {
      expect(parseAgyModels(bad)).toEqual([]);
    }
  });
});

describe('offeredAgyModels', () => {
  const persisted = [{ id: 'old', name: 'Old' }];

  it('uses the live list after a signed-in probe', () => {
    const live = [{ id: 'new', name: 'New' }];
    expect(
      offeredAgyModels({ status: 'signed-in', version: '1.5.18', models: live }, persisted)
    ).toEqual(live);
  });

  it('falls back to the persisted list while the status is unknown', () => {
    expect(offeredAgyModels({ status: 'unknown' }, persisted)).toEqual(persisted);
    expect(offeredAgyModels({ status: 'unknown' }, [])).toEqual([]);
  });

  it('offers nothing beyond the default once agy is known to be unavailable', () => {
    expect(offeredAgyModels({ status: 'signed-out', version: '1.5.18' }, persisted)).toEqual([]);
    expect(offeredAgyModels({ status: 'not-installed' }, persisted)).toEqual([]);
    expect(offeredAgyModels({ status: 'too-old', version: '1.4.0' }, persisted)).toEqual([]);
  });
});

describe('sameAgyAuth', () => {
  const signedIn = {
    status: 'signed-in' as const,
    version: '1.5.18',
    models: [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' },
    ],
  };

  it('same status and list are equal, order of models does not matter', () => {
    expect(sameAgyAuth(signedIn, { ...signedIn })).toBe(true);
    expect(sameAgyAuth(signedIn, { ...signedIn, models: [...signedIn.models].reverse() })).toBe(
      true
    );
    expect(
      sameAgyAuth(
        { status: 'signed-out', version: '1.5.18' },
        { status: 'signed-out', version: '1.5.18' }
      )
    ).toBe(true);
    expect(sameAgyAuth({ status: 'unknown' }, { status: 'unknown' })).toBe(true);
    expect(sameAgyAuth({ status: 'not-installed' }, { status: 'not-installed' })).toBe(true);
  });

  it('model added, removed or renamed is not equal', () => {
    expect(
      sameAgyAuth(signedIn, { ...signedIn, models: [...signedIn.models, { id: 'c', name: 'C' }] })
    ).toBe(false);
    expect(sameAgyAuth(signedIn, { ...signedIn, models: [signedIn.models[0]] })).toBe(false);
    expect(
      sameAgyAuth(signedIn, {
        ...signedIn,
        models: [
          { id: 'a', name: 'Renamed' },
          { id: 'b', name: 'B' },
        ],
      })
    ).toBe(false);
  });

  it('different kinds are never equal', () => {
    expect(sameAgyAuth(signedIn, { status: 'signed-out', version: '1.5.18' })).toBe(false);
    expect(sameAgyAuth({ status: 'unknown' }, { status: 'not-installed' })).toBe(false);
  });

  it('version change alone makes versioned kinds unequal', () => {
    expect(sameAgyAuth(signedIn, { ...signedIn, version: '1.5.19' })).toBe(false);
    expect(
      sameAgyAuth(
        { status: 'signed-out', version: '1.5.18' },
        { status: 'signed-out', version: '1.5.19' }
      )
    ).toBe(false);
  });
});
