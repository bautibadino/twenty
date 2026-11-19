import { type SerializedFileData } from '@/types/SerializedFileData';
import { applySerializedEventClipboardData } from '@/remote/elements/utils/applySerializedEventClipboardData';

type SynthesizedClipboardItem = {
  kind: string;
  type: string;
  getAsFile: () => unknown;
  getAsString: (callback?: (data: string) => void) => void;
};

type SynthesizedClipboardData = {
  types: string[];
  files: unknown[];
  items: SynthesizedClipboardItem[];
  getData: (format: string) => string;
  setData: (format: string, data: string) => void;
};

const applyToEvent = (eventData: {
  type: string;
  clipboardText?: string;
  clipboardFiles?: SerializedFileData[];
}): SynthesizedClipboardData | undefined => {
  const event: Record<string, unknown> = {};
  applySerializedEventClipboardData(event, eventData);
  return event.clipboardData as SynthesizedClipboardData | undefined;
};

describe('applySerializedEventClipboardData', () => {
  it('should expose the pasted text through getData on a paste event', () => {
    const clipboardData = applyToEvent({
      type: 'paste',
      clipboardText: 'pasted text',
    });

    expect(clipboardData?.getData('text')).toBe('pasted text');
    expect(clipboardData?.getData('text/plain')).toBe('pasted text');
    expect(clipboardData?.types).toEqual(['text/plain']);
  });

  it('should return an empty string for other formats', () => {
    const clipboardData = applyToEvent({
      type: 'paste',
      clipboardText: 'pasted text',
    });

    expect(clipboardData?.getData('text/html')).toBe('');
  });

  it('should synthesize an empty clipboard for copy and cut events', () => {
    for (const type of ['copy', 'cut']) {
      const clipboardData = applyToEvent({ type });

      expect(clipboardData?.getData('text')).toBe('');
      expect(clipboardData?.types).toEqual([]);
      expect(clipboardData?.setData('text/plain', 'x')).toBeUndefined();
    }
  });

  it('should expose pasted files through files and items', () => {
    const file = new File(['image'], 'screenshot.png', { type: 'image/png' });

    const clipboardData = applyToEvent({
      type: 'paste',
      clipboardFiles: [file],
    });

    expect(clipboardData?.types).toEqual(['Files']);
    expect(clipboardData?.files).toEqual([file]);
    expect(clipboardData?.items).toHaveLength(1);
    expect(clipboardData?.items[0].kind).toBe('file');
    expect(clipboardData?.items[0].type).toBe('image/png');
    expect(clipboardData?.items[0].getAsFile()).toBe(file);
    expect(clipboardData?.getData('text')).toBe('');
  });

  it('should keep text and files together when both are pasted', () => {
    const file = new File(['image'], 'screenshot.png', { type: 'image/png' });

    const clipboardData = applyToEvent({
      type: 'paste',
      clipboardText: 'caption',
      clipboardFiles: [file],
    });

    expect(clipboardData?.types).toEqual(['text/plain', 'Files']);
    expect(clipboardData?.getData('text/plain')).toBe('caption');
    expect(clipboardData?.items.map((item) => item.kind)).toEqual([
      'string',
      'file',
    ]);

    const getAsStringCallback = jest.fn();
    clipboardData?.items[0].getAsString(getAsStringCallback);
    expect(getAsStringCallback).toHaveBeenCalledWith('caption');
  });

  it('should expose empty files and items for a text-less paste', () => {
    const clipboardData = applyToEvent({ type: 'paste' });

    expect(clipboardData?.files).toEqual([]);
    expect(clipboardData?.items).toEqual([]);
  });

  it('should not synthesize clipboard data for other event types', () => {
    expect(applyToEvent({ type: 'input' })).toBeUndefined();
  });
});
