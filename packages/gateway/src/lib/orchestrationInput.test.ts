import { describe, expect, it } from 'vitest';
import { launchMarkers } from './orchestrationInput.js';

describe('launchMarkers', () => {
  it('reads a payload with no marker as a full-standing, non-MCP launch', () => {
    expect(launchMarkers({ payload: { pinned: {} } })).toEqual({
      mcpLaunched: false,
      withheld: false,
    });
    expect(launchMarkers({ payload: null })).toEqual({ mcpLaunched: false, withheld: false });
  });

  it('withholds standing for a scoped launch without making it an MCP launch', () => {
    expect(launchMarkers({ payload: { launchedWithoutPlatformAdmin: true } })).toEqual({
      mcpLaunched: false,
      withheld: true,
    });
  });

  it('withholds standing for an MCP launch from before the flag existed', () => {
    expect(launchMarkers({ payload: { mcpLaunched: true } })).toEqual({
      mcpLaunched: true,
      withheld: true,
    });
  });

  it('fails closed on both when the root work request is missing', () => {
    expect(launchMarkers(null)).toEqual({ mcpLaunched: true, withheld: true });
    expect(launchMarkers(undefined)).toEqual({ mcpLaunched: true, withheld: true });
  });
});
