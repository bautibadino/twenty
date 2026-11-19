import { type SerializedEventData } from '@/types/SerializedEventData';

const CLIPBOARD_EVENT_TYPES = new Set(['copy', 'cut', 'paste']);
const CLIPBOARD_TEXT_FORMATS = new Set(['text', 'text/plain']);

export const applySerializedEventClipboardData = (
  event: object,
  eventData: SerializedEventData,
): void => {
  if (!CLIPBOARD_EVENT_TYPES.has(eventData.type)) {
    return;
  }

  const clipboardText = eventData.clipboardText ?? '';
  const clipboardFiles = eventData.clipboardFiles ?? [];

  const types = [
    ...(clipboardText === '' ? [] : ['text/plain']),
    ...(clipboardFiles.length === 0 ? [] : ['Files']),
  ];

  const items = [
    ...(clipboardText === ''
      ? []
      : [
          {
            kind: 'string',
            type: 'text/plain',
            getAsFile: () => null,
            getAsString: (callback?: (data: string) => void) =>
              callback?.(clipboardText),
          },
        ]),
    ...clipboardFiles.map((file) => ({
      kind: 'file',
      type: file.type,
      getAsFile: () => file,
      getAsString: () => undefined,
    })),
  ];

  Object.defineProperty(event, 'clipboardData', {
    value: {
      types,
      files: clipboardFiles,
      items,
      getData: (format: string) =>
        CLIPBOARD_TEXT_FORMATS.has(format) ? clipboardText : '',
      setData: () => undefined,
    },
    configurable: true,
    enumerable: true,
    writable: true,
  });
};
