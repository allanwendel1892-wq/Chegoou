import { Company, Order } from '../types';
import { loadPrintConfig, printHtmlOnPrinter } from './printService';

// Evita que texto digitado (nome do cliente, descrição) quebre o HTML da etiqueta
const esc = (s: any) =>
    String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

// Tamanho da fonte proporcional ao tamanho do texto, para nomes longos não estourarem a etiqueta
const fit = (text: string, sizes: [number, number][], min: number) => {
    for (const [maxLen, px] of sizes) if (text.length <= maxLen) return px;
    return min;
};

const HEART_SVG =
    '<svg width="13" height="13" viewBox="0 0 24 24" style="vertical-align:-2px" xmlns="http://www.w3.org/2000/svg">' +
    '<path fill="#000" d="M12 21s-7.5-4.6-9.6-9.2C.9 8.4 2.7 5 6 5c2 0 3.4 1.1 4.2 2.5C11 6.1 12.4 5 14.4 5c3.3 0 5.1 3.4 3.6 6.8C19.5 16.4 12 21 12 21z" transform="translate(0 -1)"/></svg>';

/**
 * Etiqueta de identificação do pedido (papel térmico 80mm).
 * Tudo em preto sobre branco; a logo sai em escala de cinza, redonda.
 */
export const buildOrderLabelHtml = (company: Pick<Company, 'name' | 'description' | 'logo'>, order: Pick<Order, 'customerName'>) => {
    const title = (company.name || '').trim().toUpperCase();
    const customer = (order.customerName || 'Cliente').trim().toUpperCase();
    const description = (company.description || '').trim();

    const titlePx = fit(title, [[10, 38], [16, 30], [24, 24]], 19);
    const namePx = fit(customer, [[12, 32], [20, 25], [30, 20]], 16);

    const logoHtml = company.logo
        ? `<div class="logo"><img src="${esc(company.logo)}" alt="" crossorigin="anonymous" /></div>`
        : '';

    return `
<html>
<head>
    <meta charset="utf-8" />
    <title>Etiqueta - ${esc(customer)}</title>
    <style>
        * { box-sizing: border-box; }
        body {
            font-family: Arial, Helvetica, sans-serif;
            width: 72mm;
            margin: 0 auto;
            padding: 4mm 0;
            color: #000;
            background: #fff;
            text-align: center;
        }
        .title    { font-size: ${titlePx}px; font-weight: 900; letter-spacing: 1px; line-height: 1.05; }
        .special  { font-size: 12px; font-weight: 700; letter-spacing: 3px; margin-top: 6px; }
        .rule     { border: 0; border-top: 2px solid #000; margin: 12px 0; }
        .for      { font-size: 12px; letter-spacing: 3px; margin-top: 4px; }
        .name     { font-size: ${namePx}px; font-weight: 900; line-height: 1.1; margin: 8px 0 10px; word-break: break-word; }
        .desc     { font-size: 14px; font-weight: 700; line-height: 1.3; padding: 0 3mm; white-space: pre-wrap; word-break: break-word; }
        
.logo {
    width: 26mm;
    height: 26mm;
    margin: 14px auto 0;
    border-radius: 50%;
    overflow: hidden;
    border: 2px solid #000;
    background: #fff;
    display: flex;
    align-items: center;
    justify-content: center;
}

.logo img {
    width: 100%;
    height: 100%;
    object-fit: contain;
    display: block;
    padding: 2mm;
}
        .thanks   { font-size: 12px; font-weight: 700; margin-top: 12px; }
        @media print {
            @page { margin: 0; size: 80mm auto; }
        }
    </style>
</head>
<body>
    <div class="title">${esc(title)}</div>
    <div class="special">PEDIDO ESPECIAL</div>
    <hr class="rule" />
    <div class="for">PREPARADO PARA</div>
    <div class="name">${esc(customer)}</div>
    ${description ? `<div class="desc">${esc(description)}</div>` : ''}
    ${logoHtml}
    <hr class="rule" />
    <div class="thanks">Obrigado por escolher a gente ${HEART_SVG}</div>
</body>
</html>`;
};

// Espera as imagens carregarem (a logo) antes de mandar para a impressora
const waitForImages = (doc: Document, timeoutMs = 4000) =>
    new Promise<void>(resolve => {
        const imgs = Array.from(doc.images);
        const pending = imgs.filter(i => !i.complete);
        if (pending.length === 0) return resolve();
        let left = pending.length;
        const done = () => { if (--left <= 0) resolve(); };
        pending.forEach(i => { i.addEventListener('load', done); i.addEventListener('error', done); });
        setTimeout(resolve, timeoutMs);
    });

const printViaBrowser = (html: string) => {
    const iframe = document.createElement('iframe');
    iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
    document.body.appendChild(iframe);

    const doc = iframe.contentWindow?.document;
    if (!doc) { document.body.removeChild(iframe); return; }
    doc.write(html);
    doc.close();

    waitForImages(doc).then(() => {
        iframe.contentWindow?.focus();
        iframe.contentWindow?.print();
        setTimeout(() => { if (iframe.parentNode) document.body.removeChild(iframe); }, 2000);
    });
};

/**
 * Imprime a etiqueta: 1 via na impressora do CAIXA (se configurada, via QZ Tray),
 * senão abre a impressão do navegador.
 */
export const printOrderLabel = async (company: Pick<Company, 'name' | 'description' | 'logo'>, order: Pick<Order, 'customerName'>) => {
    const html = buildOrderLabelHtml(company, order);
    const config = loadPrintConfig();
    const printer = config.cashier.enabled ? config.cashier.printerName : '';

    if (!printer) {
        printViaBrowser(html);
        return;
    }

    try {
        await printHtmlOnPrinter(printer, html, 1);
    } catch (e: any) {
        console.error('Falha ao imprimir etiqueta:', e);
        alert('Não foi possível imprimir a etiqueta.\n\nVerifique se o QZ Tray está aberto e se a impressora está ligada.');
    }
};
