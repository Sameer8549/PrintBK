import React, { useState } from 'react';
import { Brand, Icon, Segmented, Topbar } from '../../components/ui';
import { Screen, Sheet } from '../../lib/types';
import { notify } from '../../lib/store';
import { useBasket } from '../../store/basket';
import { useShopConfig } from '../../store/shopConfig';
import { browseAndAddFiles, processAndAddFiles } from '../../lib/filePicker';

function ReportUpload({
  go,
  setSheet,
}: {
  go: (screen: Screen) => void;
  setSheet?: (sheet: Sheet) => void;
}) {
  const [tab, setTab] = useState('Report');
  const cfg = useShopConfig(s => s.config);
  const basket = useBasket();
  const addFile = useBasket(s => s.addFile);
  const isOpen = cfg.open !== false;
  const isReportAvail = cfg.services?.report?.available !== false;
  const isBwAvail = (cfg.services?.document_bw?.available !== false) && (cfg.services?.bw?.available !== false);
  const isColourAvail = (cfg.services?.document_colour?.available !== false) && (cfg.services?.colour?.available !== false);
  const reportFiles = (basket.files || []).filter(f => Boolean((f as any).isReport));

  const handleUploadClick = () => {
    if (!isOpen) {
      notify(cfg.announcement || 'Shop is currently closed. Ordering is paused.');
      return;
    }
    if (!isReportAvail) {
      notify(cfg.services?.report?.reason || 'Report printing is temporarily unavailable today.');
      return;
    }
    if (!isBwAvail && !isColourAvail) {
      notify(cfg.services?.bw?.reason || cfg.services?.colour?.reason || 'Printing is temporarily unavailable today.');
      return;
    }
    browseAndAddFiles(go, addFile, { isReport: true });
  };

  return (
    <main className="page entry">
      <Topbar title="Report Upload" back onBack={() => go('entry')} />

      <div style={{ margin: '8px 0 14px' }}>
        <Segmented
          values={['Documents', 'Photos', 'Report']}
          selected={tab}
          onSelect={(v) => {
            setTab(v);
            if (v === 'Documents') go('entry');
            if (v === 'Photos') go('photos');
          }}
        />
      </div>

      <section className="shop-intro" style={{ paddingTop: 6, paddingBottom: 10 }}>
        <div className="eyebrow">REPORT PRINTING</div>
        <h1 style={{ fontSize: 28 }}>Upload Reports</h1>
        <p style={{ fontSize: 13, color: '#475569', marginTop: 6, lineHeight: 1.45 }}>
          Each report file keeps its own settings without merging. B&amp;W and Colour reports print separately in one order.
        </p>
      </section>

      <button
        className="drop-zone"
        onClick={handleUploadClick}
        onDragOver={(e) => {
          e.preventDefault();
          if (isOpen) e.dataTransfer.dropEffect = 'copy';
        }}
        onDrop={(e) => {
          e.preventDefault();
          if (!isOpen) {
            notify(cfg.announcement || 'Shop is currently closed. Ordering is paused.');
            return;
          }
          if (e.dataTransfer?.files?.length) {
            processAndAddFiles(Array.from(e.dataTransfer.files), go, addFile, { isReport: true });
          }
        }}
        style={{ opacity: isOpen ? 1 : 0.65 }}
      >
        <span className="upload-icon"><Icon name="upload" size={24} /></span>
        <strong>{isOpen ? 'Drop your report files here' : 'Ordering is paused'}</strong>
        <small>{isOpen ? 'or tap to browse · Per-file settings kept separate' : 'Shop is currently closed'}</small>
        <span className="format-row">{['PDF', 'DOCX', 'PPT', 'XLSX', 'JPG', 'PNG'].map(x => <i key={x}>{x}</i>)}</span>
      </button>

      {reportFiles.length > 0 && (
        <button className="reprint-card" onClick={() => go('basket')}>
          <span className="mini-ticket">
            <b>{reportFiles.length}</b>
            <i>report{reportFiles.length !== 1 ? 's' : ''} in basket</i>
          </span>
          <span>
            <small>Configure per-file settings &amp; pay</small>
            <strong>Open basket</strong>
          </span>
          <Icon name="chevron" />
        </button>
      )}

      {setSheet && (
        <button className="price-strip" onClick={() => setSheet('breakdown')}>
          <span>Separate Per-File Settings</span>
          <i />
          <span>Custom Range Supported</span>
          <i />
          <span>B&amp;W + Colour Split</span>
        </button>
      )}
    </main>
  );
}

export default ReportUpload;
