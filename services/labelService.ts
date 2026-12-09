import { Company, Order, Product } from '../types';

const escapeHtml = (text: string): string =>
  String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');

/**
 * Retorna apenas o primeiro nome (até o primeiro espaço).
 */
const getFirstName = (fullName: string | undefined | null, fallback = 'CLIENTE'): string => {
  const first = (fullName ?? '').trim().split(/\s+/)[0];
  return first || fallback;
};

const waitForImages = (doc: Document, timeoutMs = 4500): Promise<void> => {
  const images = Array.from(doc.images);
  if (images.length === 0) return Promise.resolve();

  const imagePromises = images.map(
    (img) =>
      new Promise<void>((resolve) => {
        const finish = () => {
          if (typeof img.decode === 'function') {
            img.decode().then(resolve).catch(resolve);
          } else {
            resolve();
          }
        };

        if (img.complete) {
          finish();
          return;
        }

        img.onload = finish;
        img.onerror = () => resolve();
      })
  );

  const timeoutPromise = new Promise<void>((resolve) => {
    setTimeout(resolve, timeoutMs);
  });

  return Promise.race([Promise.all(imagePromises).then(() => {}), timeoutPromise]);
};

/**
 * Monta a lista de itens da etiqueta usando a MESMA regra de frações do
 * Kanban e do cupom: grupos "dividePrice" (ou "sabor" em produto pizza)
 * viram "1/2 Sabor", "1/3 Sabor", etc.
 */
const buildItemsHtml = (order: any, products: Product[]): string => {
  const items: any[] = Array.isArray(order.items) ? order.items : [];
  if (items.length === 0) return '';

  const rows = items
    .map((item) => {
      const itemName = String(item.productName || item.name || item.product?.name || 'Item');
      const originalProduct: any = products.find((p) => p.name === item.productName);
      const isPizza = item.pricingMode === 'pizza' || originalProduct?.pricingMode === 'pizza';
      const selected: any[] = Array.isArray(item.selectedOptions) ? item.selectedOptions : [];

      const groups: Record<string, string[]> = {};
      selected.forEach((opt) => {
        const g = String(opt.groupName || '');
        if (!groups[g]) groups[g] = [];
        groups[g].push(String(opt.optionName || opt.name || ''));
      });

      const optionsHtml = Object.entries(groups)
        .map(([gName, opts]) => {
          const snapshotDivide = selected.some(
            (opt) => String(opt.groupName || '') === gName && opt.dividePrice === true
          );
          const originalGroup = originalProduct?.groups?.find(
            (g: any) => g.name === gName || String(g.name).toUpperCase() === gName
          );
          const divide = !!(
            snapshotDivide ||
            originalGroup?.dividePrice ||
            (isPizza && gName.toLowerCase().includes('sabor'))
          );

          if (divide) {
            const fraction = opts.length > 1 ? `1/${opts.length} ` : '';
            return opts
              .map((o) => `<span class="opt"><b>+ ${escapeHtml(fraction + o)}</b></span>`)
              .join('');
          }

          const label = gName ? `<b>${escapeHtml(gName.toUpperCase())}:</b> ` : '+ ';
          return `<span class="opt">${label}${escapeHtml(opts.join(', '))}</span>`;
        })
        .join('');

      return `
        <li>
          <span class="item-qty">${Number(item.quantity) || 1}x</span>
          <span class="item-text">
            <strong>${escapeHtml(itemName)}</strong>
            ${optionsHtml}
          </span>
        </li>`;
    })
    .join('');

  return `
    <section class="items-block">
      <p class="micro-label">ITENS DO PEDIDO</p>
      <ul class="items-list">${rows}</ul>
    </section>
  `;
};

export const printOrderLabel = async (
  company: Company,
  order: Order,
  products: Product[] = []
): Promise<void> => {
  const restaurantName = escapeHtml((company.name || 'RESTAURANTE').trim().toUpperCase());
  // Apenas o primeiro nome do cliente, para evitar etiquetas com nomes gigantes
  const customerName = escapeHtml(getFirstName(order.customerName).toUpperCase());
  const slogan = escapeHtml(
    (company.description || 'A qualidade que você espera. Com o carinho que você merece!!').trim()
  );
  const logoUrl = (company.logo || '').trim();

  const logoHtml = logoUrl
    ? `
      <div class="brand-medallion">
        <div class="brand-medallion-inner">
          <img
            src="${escapeHtml(logoUrl)}"
            alt="${restaurantName}"
            onerror="this.closest('.brand-medallion').style.display='none'"
          />
        </div>
      </div>
    `
    : '';

  // --- ITENS DO PEDIDO (com frações 1/2, 1/3...) ---
  const itemsHtml = buildItemsHtml(order, products);

  // --- OBSERVAÇÃO DO CLIENTE ---
  const notes = String((order as any).customerNotes || '').trim();
  const notesHtml = notes
    ? `
      <section class="notes-block">
        <p class="micro-label">OBSERVAÇÃO DO CLIENTE</p>
        <p class="notes-text">${escapeHtml(notes)}</p>
      </section>
    `
    : '';

  const htmlContent = `
    <!DOCTYPE html>
    <html lang="pt-BR">
      <head>
        <meta charset="UTF-8" />
        <title>Etiqueta #${escapeHtml(order.id.slice(-4))}</title>
        <style>
          * {
            box-sizing: border-box;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }

          body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
            width: 80mm;
            margin: 0;
            padding: 6mm 5mm;
            background: #ffffff;
            color: #000000;
            text-align: center;
          }

          .label-sheet {
            width: 100%;
            border-top: 2.5px solid #000000;
            border-bottom: 2.5px solid #000000;
            padding: 12px 2px 14px 2px;
            break-inside: avoid;
            page-break-inside: avoid;
          }

          .header {
            padding-bottom: 12px;
            border-bottom: 1px solid #000000;
          }

          .restaurant-name {
            font-size: 16px;
            font-weight: 900;
            letter-spacing: 0.14em;
            line-height: 1.2;
            margin: 0 0 8px 0;
            word-break: break-word;
          }

          .special-badge {
            display: inline-block;
            background: #000000;
            color: #ffffff;
            font-size: 10px;
            font-weight: 800;
            letter-spacing: 0.22em;
            text-transform: uppercase;
            padding: 5px 14px;
            border-radius: 999px;
          }

          .recipient-block {
            padding: 16px 0 14px 0;
          }

          .micro-label {
            font-size: 10px;
            font-weight: 700;
            letter-spacing: 0.26em;
            text-transform: uppercase;
            margin: 0 0 6px 0;
          }

          .customer-name {
            font-size: 30px;
            font-weight: 900;
            letter-spacing: -0.02em;
            line-height: 1.05;
            margin: 0;
            word-break: break-word;
          }

          /* ITENS E OBSERVAÇÃO */
          .items-block,
          .notes-block {
            text-align: left;
            padding: 10px 0;
            border-top: 1px dashed #000000;
          }

          .items-block .micro-label,
          .notes-block .micro-label {
            text-align: center;
          }

          .items-list {
            list-style: none;
            margin: 0;
            padding: 0;
          }

          .items-list li {
            display: flex;
            gap: 6px;
            padding: 4px 0;
            font-size: 12px;
            line-height: 1.3;
          }

          .item-qty {
            font-weight: 900;
            min-width: 24px;
          }

          .item-text {
            flex: 1;
          }

          .item-text strong {
            font-weight: 800;
            display: block;
          }

          .item-text .opt {
            display: block;
            font-size: 11px;
            padding-left: 6px;
          }

          .notes-text {
            font-size: 12px;
            font-weight: 700;
            margin: 0;
            word-break: break-word;
            white-space: pre-wrap;
          }

          .brand-block {
            padding: 14px 0 14px 0;
            border-top: 1px dashed #000000;
          }

          .slogan {
            font-size: 13.5px;
            font-weight: 700;
            line-height: 1.35;
            margin: 0 auto 14px auto;
            max-width: 92%;
          }

          .brand-medallion {
            width: 108px;
            height: 108px;
            border-radius: 50%;
            border: 2px solid #000000;
            padding: 3px;
            margin: 0 auto;
            background: #ffffff;
          }

          .brand-medallion-inner {
            width: 100%;
            height: 100%;
            border-radius: 50%;
            border: 1px solid #000000;
            overflow: hidden;
            display: flex;
            align-items: center;
            justify-content: center;
          }

          .brand-medallion-inner img {
            width: 100%;
            height: 100%;
            object-fit: cover;
            display: block;
          }

          .footer {
            padding-top: 10px;
          }

          .ornament-divider {
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 8px;
            margin-bottom: 10px;
          }

          .ornament-divider span.line {
            flex: 1;
            height: 1px;
            background: #000000;
          }

          .ornament-divider span.diamond {
            font-size: 9px;
            line-height: 1;
          }

          .thanks-text {
            font-size: 12.5px;
            font-weight: 800;
            letter-spacing: 0.02em;
            margin: 0;
          }

          @media print {
            @page {
              margin: 0;
              size: 80mm auto;
            }

            body {
              margin: 0;
              padding: 4mm 4.5mm;
            }
          }
        </style>
      </head>
      <body>
        <main class="label-sheet">
          <header class="header">
            <h2 class="restaurant-name">${restaurantName}</h2>
            <div class="special-badge">&#9733; PEDIDO ESPECIAL &#9733;</div>
          </header>

          <section class="recipient-block">
            <p class="micro-label">PREPARADO PARA</p>
            <h1 class="customer-name">${customerName}</h1>
          </section>

          ${itemsHtml}
          ${notesHtml}

          <section class="brand-block">
            <p class="slogan">${slogan}</p>
            ${logoHtml}
          </section>

          <footer class="footer">
            <div class="ornament-divider">
              <span class="line"></span>
              <span class="diamond">&#9670;</span>
              <span class="line"></span>
            </div>
            <p class="thanks-text">Obrigado por escolher a gente &#9829;</p>
          </footer>
        </main>
      </body>
    </html>
  `;

  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  document.body.appendChild(iframe);

  const iframeWin = iframe.contentWindow;
  const iframeDoc = iframeWin?.document;

  if (!iframeWin || !iframeDoc) {
    document.body.removeChild(iframe);
    return;
  }

  iframeDoc.open();
  iframeDoc.write(htmlContent);
  iframeDoc.close();

  // Mantém a espera pelo download e decodificação da logo antes de abrir a impressão
  await waitForImages(iframeDoc);

  const cleanup = () => {
    if (iframe.parentNode) {
      iframe.parentNode.removeChild(iframe);
    }
  };

  iframeWin.onafterprint = cleanup;
  setTimeout(cleanup, 60_000);

  iframeWin.focus();
  iframeWin.print();
};
