import { OpenSheetMusicDisplay } from 'opensheetmusicdisplay';

/**
 * Lazy-loads jsPDF + svg2pdf.js and renders OSMD SVG pages into a compressed A4 vector PDF Blob
 * (supports the 2-step "準備 PDF -> 點擊下載" workflow for reliable mobile/Safari/Chrome downloads).
 */
export async function prepareMusicXmlPdfBlob(xml: string, measuresPerLine = 4): Promise<Blob> {
  const container = document.createElement('div');
  container.style.cssText =
    'position:absolute;left:-99999px;top:0;width:794px;background:#ffffff;color:#000000;';
  document.body.appendChild(container);

  try {
    const osmd = new OpenSheetMusicDisplay(container, {
      autoResize: false,
      backend: 'svg',
      drawingParameters: 'compacttight',
      pageFormat: 'A4_P',
      drawTitle: true,
      drawSubtitle: false,
      drawPartNames: false,
      drawMeasureNumbers: true,
    });
    osmd.EngravingRules.RenderXMeasuresPerLineAkaSystem = measuresPerLine;
    osmd.EngravingRules.NewSystemAtXMLNewSystemAttribute = true;
    await osmd.load(xml);
    osmd.render();

    const svgs = Array.from(container.querySelectorAll('svg'));
    if (!svgs.length) throw new Error('無法產生 SVG 譜面');

    const [{ jsPDF }, { svg2pdf }] = await Promise.all([
      import('jspdf'),
      import('svg2pdf.js'),
    ]);

    const pdf = new jsPDF({
      unit: 'pt',
      format: 'a4',
      orientation: 'portrait',
      compress: true,
    });
    const pageW = pdf.internal.pageSize.getWidth();
    const pageH = pdf.internal.pageSize.getHeight();
    const margin = 24;

    for (let i = 0; i < svgs.length; i++) {
      if (i > 0) pdf.addPage('a4', 'portrait');
      const svg = svgs[i];
      const w = svg.width.baseVal.value || 794;
      const h = svg.height.baseVal.value || 1123;
      const scale = Math.min((pageW - margin * 2) / w, (pageH - margin * 2) / h);
      await svg2pdf(svg, pdf, {
        x: margin,
        y: margin,
        width: w * scale,
        height: h * scale,
      });
    }

    return pdf.output('blob');
  } finally {
    container.remove();
  }
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.pdf') ? filename : `${filename}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}
