/* =====================================================================
 * groundSource.js — nguồn nét cho nền tổng mặt bằng (PDF hoặc ảnh lớn).
 * Dùng chung cho admin.html (vẽ 2D + xem trước 3D) và viewer.html (mặt đất 3D).
 *
 * Vì sao cần: ảnh nền cũ bị thu về 3000px rồi lưu thẳng vào JSON / localStorage (giới hạn ~5MB),
 * phóng to là vỡ hạt. Giờ giữ nguyên FILE GỐC trong IndexedDB và chỉ vẽ ĐÚNG VÙNG ĐANG NHÌN ở đúng
 * độ phân giải màn hình (giống mặt bằng ở web chính): PDF thì vẽ lại từ nét vector nên phóng bao nhiêu
 * cũng nét; ảnh lớn thì cắt đúng vùng từ ảnh gốc.
 *
 * Dữ liệu dự án chỉ lưu tham chiếu nhỏ:
 *   ground.source = { id, kind: "pdf" | "image", name, page, size }
 *   ground.image  = ảnh xem trước ~3000px (vẫn giữ để mở nhanh / máy không có file gốc)
 *   ground.sourceData = "data:..."  (chỉ có trong file JSON xuất ra khi chọn kèm file gốc)
 *
 * API:
 *   GroundSource.save(fileOrBlob)            → { id, kind, name, size, pages }   (cất file vào IndexedDB)
 *   GroundSource.open(source, page?)         → handle (mở 1 lần, dùng lại)
 *   GroundSource.importDataUrl(dataUrl, src) → source mới (cất file đi kèm JSON vào IndexedDB)
 *   GroundSource.exportDataUrl(source)       → "data:..." để kèm vào JSON
 *   handle = { kind, width, height, render(nx, ny, nw, nh, outW, outH, channel) → Promise<canvas>, preview(maxSide) → dataURL }
 *     (nx, ny, nw, nh: vùng cần vẽ, tính theo tỉ lệ 0–1 của cả trang / ảnh;
 *      channel: mỗi nơi vẽ một kênh — vùng mới của cùng kênh hủy vùng cũ đang vẽ dở)
 * ===================================================================== */
(function () {
  'use strict';

  const DB = 'project3d-files', STORE = 'files';
  const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
  const PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  // ---------------------------------------------------------------- IndexedDB
  let dbP = null;
  function db() {
    return dbP ||= new Promise((ok, no) => {
      if (!('indexedDB' in window)) return no(new Error('Trình duyệt không hỗ trợ IndexedDB'));
      const openAt = ver => {
        const r = ver ? indexedDB.open(DB, ver) : indexedDB.open(DB);
        r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE); };
        r.onsuccess = () => {
          const d = r.result;
          // kho đã có nhưng thiếu bảng (vd bị tạo dở) → mở lại ở phiên bản kế để tạo bảng
          if (!d.objectStoreNames.contains(STORE)) { const v = d.version + 1; d.close(); openAt(v); return; }
          ok(d);
        };
        r.onerror = () => { dbP = null; no(r.error || new Error('Không mở được kho file của trình duyệt')); };
      };
      openAt(0);
    });
  }
  async function tx(mode, fn) {
    const d = await db();
    return new Promise((ok, no) => {
      const t = d.transaction(STORE, mode), req = fn(t.objectStore(STORE));
      t.oncomplete = () => ok(req && req.result);
      t.onerror = t.onabort = () => no(t.error || new Error('Lỗi kho file của trình duyệt'));
    });
  }
  const putFile = (id, rec) => tx('readwrite', s => s.put(rec, id));
  const getFile = id => tx('readonly', s => s.get(id));

  // ---------------------------------------------------------------- pdf.js (tải khi cần, dùng chung với admin nếu đã có)
  let pdfjsP = null;
  function pdfjs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    return pdfjsP ||= new Promise((ok, no) => {
      const s = document.createElement('script');
      s.src = PDFJS;
      s.onload = () => { window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER; ok(window.pdfjsLib); };
      s.onerror = () => { pdfjsP = null; no(new Error('Không tải được thư viện đọc PDF (cần mạng)')); };
      document.head.appendChild(s);
    });
  }

  const isPdf = f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '');
  const uid = () => 'gs_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  // Mỗi lần chỉ vẽ một vùng: vùng mới tới thì hủy vùng cũ đang vẽ dở (cuộn / zoom liên tục không bị dồn việc)
  function serial() {
    let chain = Promise.resolve();
    return job => { const p = chain.then(job, job); chain = p.catch(() => {}); return p; };
  }

  function whiteCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    return c;
  }

  // ---------------------------------------------------------------- mở nguồn
  async function openPdf(blob, pageNo) {
    const lib = await pdfjs();
    const doc = await lib.getDocument({ data: await blob.arrayBuffer() }).promise;
    const n = Math.min(Math.max(1, pageNo || 1), doc.numPages);
    const page = await doc.getPage(n);
    const v1 = page.getViewport({ scale: 1 });
    const queue = serial();
    const current = new Map();   // kênh → lần vẽ đang chạy (2D admin và 3D xem trước không hủy lẫn nhau)
    return {
      kind: 'pdf', pages: doc.numPages, page: n,
      width: v1.width, height: v1.height,   // kích thước trang (điểm PDF) — chỉ dùng để biết tỉ lệ
      render(nx, ny, nw, nh, outW, outH, channel = 'default') {
        current.get(channel)?.cancel();   // vùng cũ của cùng kênh không còn cần nữa
        let task = null, cancelled = false;
        const me = { cancel() { cancelled = true; if (task) task.cancel(); } };
        current.set(channel, me);
        return queue(async () => {
          if (cancelled) throw new Error('cancelled');
          // vẽ cả trang ở tỉ lệ sao cho vùng (nw × nh) vừa đúng outW × outH, rồi dời để vùng đó nằm ở góc canvas
          const scale = outW / (nw * v1.width);
          const vp = page.getViewport({ scale });
          const c = whiteCanvas(outW, outH);
          task = page.render({ canvasContext: c.getContext('2d'), viewport: vp, transform: [1, 0, 0, 1, -nx * vp.width, -ny * vp.height] });
          await task.promise;
          if (current.get(channel) === me) current.delete(channel);
          return c;
        });
      },
      async preview(maxSide) {
        const k = maxSide / Math.max(v1.width, v1.height);
        const c = await this.render(0, 0, 1, 1, v1.width * k, v1.height * k, 'preview');
        return c.toDataURL('image/jpeg', .85);
      },
      close() { doc.destroy(); },
    };
  }

  async function openImage(blob) {
    let bmp;
    try { bmp = await createImageBitmap(blob); }
    catch {
      throw new Error('Ảnh quá lớn để trình duyệt giải mã. Hãy dùng bản PDF của tổng mặt bằng (nét hơn, nhẹ hơn), hoặc ảnh dưới ~16.000px mỗi cạnh.');
    }
    return {
      kind: 'image', width: bmp.width, height: bmp.height,
      async render(nx, ny, nw, nh, outW, outH) {
        const c = whiteCanvas(outW, outH), g = c.getContext('2d');
        g.imageSmoothingQuality = 'high';
        g.drawImage(bmp, nx * bmp.width, ny * bmp.height, nw * bmp.width, nh * bmp.height, 0, 0, c.width, c.height);
        return c;
      },
      async preview(maxSide) {
        const k = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
        const c = await this.render(0, 0, 1, 1, bmp.width * k, bmp.height * k);
        return c.toDataURL('image/jpeg', .85);
      },
      close() { bmp.close && bmp.close(); },
    };
  }

  const opened = new Map();   // id + trang → Promise<handle>
  function open(source, pageNo) {
    if (!source || !source.id) return Promise.reject(new Error('Thiếu nguồn nền'));
    const page = pageNo || source.page || 1;
    const key = source.id + '#' + page;
    if (!opened.has(key)) {
      const p = (async () => {
        const rec = await getFile(source.id);
        if (!rec) throw new Error('Máy này chưa có file gốc của nền tổng mặt bằng ("' + (source.name || source.id) + '"). Hãy nhập JSON có kèm file gốc hoặc tải lại file.');
        return rec.kind === 'pdf' ? openPdf(rec.blob, page) : openImage(rec.blob);
      })();
      p.catch(() => opened.delete(key));
      opened.set(key, p);
    }
    return opened.get(key);
  }

  async function save(file) {
    const kind = isPdf(file) ? 'pdf' : 'image';
    const id = uid();
    await putFile(id, { blob: file, kind, name: file.name || 'nen', type: file.type, size: file.size });
    let pages = 1;
    if (kind === 'pdf') { const h = await open({ id }, 1); pages = h.pages; }
    return { id, kind, name: file.name || 'nen', size: file.size, pages };
  }

  async function exportDataUrl(source) {
    const rec = await getFile(source.id);
    if (!rec) throw new Error('Không thấy file gốc trong trình duyệt');
    return new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => no(r.error); r.readAsDataURL(rec.blob); });
  }

  async function importDataUrl(dataUrl, source) {
    const blob = await (await fetch(dataUrl)).blob();
    const id = (source && source.id) || uid();
    const kind = (source && source.kind) || (blob.type === 'application/pdf' ? 'pdf' : 'image');
    await putFile(id, { blob, kind, name: (source && source.name) || 'nen', type: blob.type, size: blob.size });
    opened.forEach((_, k) => { if (k.startsWith(id + '#')) opened.delete(k); });
    return Object.assign({}, source, { id, kind, size: blob.size });
  }

  window.GroundSource = { save, open, exportDataUrl, importDataUrl, isPdf };
})();
