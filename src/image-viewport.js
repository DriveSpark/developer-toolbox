const padding = 20;
const maxScale = 8;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function constrainOffset(offset, viewLength, imageLength) {
  if (imageLength <= viewLength) return (viewLength - imageLength) / 2;
  return clamp(offset, viewLength - imageLength, 0);
}

export function createImageViewport(panel) {
  const viewport = panel.querySelector('.viewport');
  const zoomLevel = panel.querySelector('.zoom-level');
  const fitButton = panel.querySelector('.fit-size');
  const actualButton = panel.querySelector('.actual-size');
  let image = null;
  let mode = 'fit';
  let scale = 1;
  let x = 0;
  let y = 0;
  let drag = null;
  let previousWidth = 0;
  let previousHeight = 0;

  function fitScale() {
    return Math.min(
      1,
      Math.max(1, viewport.clientWidth - padding * 2) / image.naturalWidth,
      Math.max(1, viewport.clientHeight - padding * 2) / image.naturalHeight,
    );
  }

  function draw() {
    const width = image.naturalWidth * scale;
    const height = image.naturalHeight * scale;
    x = constrainOffset(x, viewport.clientWidth, width);
    y = constrainOffset(y, viewport.clientHeight, height);
    image.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    viewport.classList.toggle('can-pan', width > viewport.clientWidth || height > viewport.clientHeight);
    const percentage = scale * 100;
    zoomLevel.value = `${percentage < 10 ? Number(percentage.toFixed(1)) : Math.round(percentage)}%`;
    fitButton.setAttribute('aria-pressed', String(mode === 'fit'));
    actualButton.setAttribute('aria-pressed', String(mode === 'actual'));
  }

  function fit() {
    if (!image) return;
    mode = 'fit';
    scale = fitScale();
    draw();
  }

  function localPoint(event) {
    const rect = viewport.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function isOverImage(point) {
    return image && point.x >= x && point.y >= y
      && point.x <= x + image.naturalWidth * scale
      && point.y <= y + image.naturalHeight * scale;
  }

  function zoom(nextScale, point = { x: viewport.clientWidth / 2, y: viewport.clientHeight / 2 }, nextMode = 'zoom') {
    if (!image) return;
    const next = clamp(nextScale, Math.min(0.1, fitScale()), maxScale);
    const ratio = next / scale;
    x = point.x - (point.x - x) * ratio;
    y = point.y - (point.y - y) * ratio;
    scale = next;
    mode = nextMode;
    draw();
  }

  function stopDrag() {
    if (drag && viewport.hasPointerCapture(drag.id)) viewport.releasePointerCapture(drag.id);
    drag = null;
    viewport.classList.remove('is-dragging');
  }

  function clear() {
    stopDrag();
    image?.remove();
    image = null;
    viewport.removeAttribute('data-photo');
    viewport.classList.remove('can-pan');
  }

  function setImage(nextImage) {
    clear();
    image = nextImage;
    image.className = 'photo';
    image.alt = '链接中的图片';
    image.draggable = false;
    image.width = image.naturalWidth;
    image.height = image.naturalHeight;
    viewport.prepend(image);
    viewport.dataset.photo = 'true';
    previousWidth = viewport.clientWidth;
    previousHeight = viewport.clientHeight;
    fit();
  }

  viewport.addEventListener('wheel', (event) => {
    if (!image || event.deltaY === 0) return;
    event.preventDefault();
    const units = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
    const step = clamp(event.deltaY * units, -160, 160);
    zoom(scale * Math.exp(-step * 0.002), localPoint(event));
  }, { passive: false });

  viewport.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !event.isPrimary || !isOverImage(localPoint(event))) return;
    drag = { id: event.pointerId, clientX: event.clientX, clientY: event.clientY, x, y, moved: false };
    viewport.setPointerCapture(event.pointerId);
  });

  viewport.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId) return;
    const dx = event.clientX - drag.clientX;
    const dy = event.clientY - drag.clientY;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    if (!viewport.classList.contains('can-pan')) return;
    viewport.classList.add('is-dragging');
    x = drag.x + dx;
    y = drag.y + dy;
    draw();
  });

  viewport.addEventListener('pointerup', (event) => {
    if (drag?.id !== event.pointerId) return;
    const point = localPoint(event);
    if (!drag.moved && isOverImage(point)) {
      if (mode === 'fit') {
        const next = fitScale() < 0.95 ? 1 : 2;
        zoom(next, point, next === 1 ? 'actual' : 'zoom');
      } else {
        fit();
      }
    }
    stopDrag();
  });

  for (const type of ['pointercancel', 'lostpointercapture']) {
    viewport.addEventListener(type, (event) => {
      if (drag?.id === event.pointerId) stopDrag();
    });
  }

  panel.querySelector('.zoom-out').addEventListener('click', () => zoom(scale / 1.25));
  panel.querySelector('.zoom-in').addEventListener('click', () => zoom(scale * 1.25));
  actualButton.addEventListener('click', () => zoom(1, undefined, 'actual'));
  fitButton.addEventListener('click', fit);

  const observer = new ResizeObserver(() => {
    if (!image) return;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    if (!width || !height) return;
    x += (width - previousWidth) / 2;
    y += (height - previousHeight) / 2;
    previousWidth = width;
    previousHeight = height;
    if (mode === 'fit') fit();
    else draw();
  });
  observer.observe(viewport);

  return { setImage, clear, dispose: () => observer.disconnect(), isImagePoint: (event) => isOverImage(localPoint(event)) };
}
