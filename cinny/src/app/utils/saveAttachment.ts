import FileSaver from 'file-saver';
import { canSaveWithDialog, saveFileAs } from '../plugins/tauri';

export const saveAttachment = async (blob: Blob, name: string): Promise<void> => {
  // Matrix attachment names come from other users. Only suggest a basename to the system dialog.
  // eslint-disable-next-line no-control-regex
  const basename = name.replace(/\\/g, '/').split('/').pop()?.replace(/[\x00-\x1f\x7f]/g, '').trim();
  const filename = !basename || basename === '.' || basename === '..' ? 'download' : basename;
  if (canSaveWithDialog()) {
    // FileSaver may navigate a WKWebView to a blob/data URL, replacing the running application.
    await saveFileAs(filename, blob);
    return;
  }
  // Passing a Blob lets FileSaver manage and release the object URL.
  FileSaver.saveAs(blob, filename);
};
