import { notify } from './store';
import { fileFromRaw, useBasket } from '../store/basket';
import { countPages } from './pdfPages';
import { detectPptOrientation } from './mergeDocuments';
import { api } from '../services/api';
import type { PrintFile } from '../store/basket';

let fileInputRef: HTMLInputElement | null = null;

export function processAndAddFiles(
  files: File[],
  go: (screen: string) => void,
  addFile: (f: PrintFile) => void,
  options?: { isReport?: boolean }
) {
  if (!files || files.length === 0) return;

  const isReport = Boolean(options?.isReport);
  const existingDocs = (useBasket.getState().files || []).filter(
    f => !(f as any).isPhotoSheet && !(f as any).isReport
  );
  const willMergeDocuments = !isReport && existingDocs.length + files.length >= 2;

  // 1. Immediately create and add all files to basket so user gets instant UI
  const createdFiles: PrintFile[] = [];
  for (const raw of files) {
    const pFile = fileFromRaw(raw);
    if (isReport) {
      (pFile as any).isReport = true;
    }
    if (raw.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|heic|heif)$/i.test(raw.name)) {
      pFile.pages = 1;
    }
    addFile(pFile);
    createdFiles.push(pFile);
  }

  if (createdFiles.length > 0) {
    useBasket.getState().setActiveFileId(createdFiles[createdFiles.length - 1].id);
  }

  // 2. Navigate to fast upload verification screen
  go('uploading');
  notify(
    isReport
      ? `${files.length} report file(s) uploaded · Separate per-file settings`
      : willMergeDocuments
        ? `${files.length} file(s) uploaded · Merging & verifying pages`
        : `${files.length} file(s) uploaded · Checking pages & settings`
  );

  // 3. Count exact pages & detect PPT orientation (upload immediately only if single doc total)
  for (let i = 0; i < files.length; i++) {
    const raw = files[i];
    const pFile = createdFiles[i];

    useBasket.getState().updateFile(pFile.id, {
      uploadStatus: 'uploading',
      uploadProgress: 10
    } as any);

    countPages(raw)
      .then((pages) => {
        if (pages && pages > 0 && pages !== pFile.pages) {
          useBasket.getState().updateFile(pFile.id, { pages });
        }
      })
      .catch((err) => {
        console.warn('Background page count failed for', raw.name, err);
      });

    if (/\.(pptx?)$/i.test(raw.name)) {
      detectPptOrientation(raw)
        .then((orient) => {
          useBasket.getState().updateFile(pFile.id, {
            hasPpt: true,
            pptNaturalOrientation: orient,
          } as any);
        })
        .catch(() => {});
    }

    if (!willMergeDocuments) {
      api.uploadFile(
        raw,
        (percent) => {
          useBasket.getState().updateFile(pFile.id, {
            uploadProgress: Math.max(10, percent)
          } as any);
        }
      )
        .then((res) => {
          if (res?.cloudId) {
            (pFile as any).cloudId = res.cloudId;
            useBasket.getState().updateFile(pFile.id, {
              cloudId: res.cloudId,
              uploadStatus: 'completed',
              uploadProgress: 100
            } as any);
          }
        })
        .catch((err) => {
          console.warn('Resilient cloud upload retry needed for', raw.name, err);
          useBasket.getState().updateFile(pFile.id, {
            uploadStatus: 'error',
            uploadError: err?.message || 'Upload failed'
          } as any);
        });
    }
  }
}

export function browseAndAddFiles(
  go: (screen: string) => void,
  addFile: (f: PrintFile) => void,
  options?: { isReport?: boolean }
) {
  if (!fileInputRef) {
    fileInputRef = document.createElement('input');
    fileInputRef.type = 'file';
    fileInputRef.multiple = true;
    fileInputRef.accept = '.pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.jpg,.jpeg,.png,.webp,.heic,.heif,image/*';
    fileInputRef.style.display = 'none';
    document.body.appendChild(fileInputRef);
  }
  fileInputRef.onchange = () => {
    if (!fileInputRef?.files?.length) return;
    const files = Array.from(fileInputRef.files);
    fileInputRef.value = '';
    processAndAddFiles(files, go, addFile, options);
  };
  fileInputRef.click();
}
