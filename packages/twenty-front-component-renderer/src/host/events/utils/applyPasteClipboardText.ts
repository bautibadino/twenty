import { isFunction, isObject, isString } from '@sniptt/guards';
import { isDefined } from 'twenty-shared/utils';

import { MAX_SERIALIZED_EVENT_TEXT_LENGTH } from '@/host/events/constants/MaxSerializedEventTextLength';
import { serializeFileList } from '@/host/events/utils/serializeFileList';
import { type SerializedEventData } from '@/types/SerializedEventData';

export const applyPasteClipboardText = (
  serializedEvent: SerializedEventData,
  domEvent: Record<string, unknown>,
): void => {
  if (serializedEvent.type !== 'paste') {
    return;
  }

  const clipboardData = domEvent.clipboardData;

  if (!isObject(clipboardData)) {
    return;
  }

  const { getData, files } = clipboardData as Record<string, unknown>;

  if (isFunction(getData)) {
    const clipboardText = getData.call(clipboardData, 'text');

    if (isString(clipboardText)) {
      serializedEvent.clipboardText = clipboardText.slice(
        0,
        MAX_SERIALIZED_EVENT_TEXT_LENGTH,
      );
    }
  }

  const clipboardFiles = serializeFileList(files);

  if (isDefined(clipboardFiles) && clipboardFiles.length > 0) {
    serializedEvent.clipboardFiles = clipboardFiles;
  }
};
