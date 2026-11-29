/* Capture receipt attachments for manual expense entry. */
import { el } from './dom.js';
import { icon } from './icons.js';
import { openModal } from './modal.js';
import { toast } from './toast.js';
import { openExpenseForm } from './expenseform.js';

const MAX_BYTES = 10 * 1024 * 1024;
const ACCEPT = /^(image\/|application\/pdf)/;

export function openCapture({ onSaved = null } = {}) {
  const fileInput = el('input', { type: 'file', accept: 'image/*,application/pdf', multiple: true, className: 'visually-hidden', tabindex: -1 });
  const cameraInput = el('input', { type: 'file', accept: 'image/*', capture: 'environment', className: 'visually-hidden', tabindex: -1 });
  fileInput.addEventListener('change', () => { start([...fileInput.files]); fileInput.value = ''; });
  cameraInput.addEventListener('change', () => { start([...cameraInput.files]); cameraInput.value = ''; });

  const drop = el('div.dropzone', {
    role: 'button', tabindex: 0, 'aria-label': 'Choose receipt files',
    onclick: () => fileInput.click(),
    onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } },
    ondragover: (e) => { e.preventDefault(); drop.classList.add('over'); },
    ondragleave: () => drop.classList.remove('over'),
    ondrop: (e) => { e.preventDefault(); drop.classList.remove('over'); start([...(e.dataTransfer?.files || [])]); },
  },
    el('div.empty-icon', { html: icon('scan', 26) }),
    el('h3', {}, 'Drop receipts here'),
    el('p', {}, 'Photos, scans, or PDFs up to 10 MB. Several at once is fine.'),
    el('div.dropzone-actions', {},
      el('button.btn.btn-primary', { type: 'button', html: icon('camera', 16, 2.2), onclick: (e) => { e.stopPropagation(); cameraInput.click(); } }, 'Take photo'),
      el('button.btn.btn-outline', { type: 'button', html: icon('upload', 16, 2.2), onclick: (e) => { e.stopPropagation(); fileInput.click(); } }, 'Choose files')
    )
  );

  const manual = el('button.btn.btn-ghost.btn-block', {
    type: 'button', style: { marginTop: '12px' },
    onclick: () => { modal.close(); openExpenseForm({ onSaved }); },
  }, 'Enter an expense without a receipt');

  const body = el('div', {}, fileInput, cameraInput, drop, manual);
  const modal = openModal({ title: 'Capture receipt', content: body });

  // Pasting an image from the clipboard also works.
  const onPaste = (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); start(files); }
  };
  document.addEventListener('paste', onPaste);
  const origClose = modal.close;
  modal.close = () => { document.removeEventListener('paste', onPaste); origClose(); };

  async function start(files) {
    const ok = files.filter((f) => ACCEPT.test(f.type || '') || /\.(jpe?g|png|webp|heic|gif|pdf)$/i.test(f.name));
    const tooBig = ok.filter((f) => f.size > MAX_BYTES);
    const usable = ok.filter((f) => f.size <= MAX_BYTES);
    if (files.length && !ok.length) { toast('Only images and PDFs can be read', { icon: 'warn' }); return; }
    if (tooBig.length) toast(`${tooBig.length} file${tooBig.length === 1 ? ' is' : 's are'} over 10 MB and skipped`, { icon: 'warn' });
    if (!usable.length) return;
    modal.close();
    for (const file of usable) {
      await new Promise(resolve => openExpenseForm({receiptFile: file, onSaved, onClose: resolve}));
    }
  }
}
