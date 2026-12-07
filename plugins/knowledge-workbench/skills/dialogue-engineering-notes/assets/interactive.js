(() => {
  'use strict';
  const svgNamespace = 'http://www.w3.org/2000/svg';
  const palette = ['#08796c', '#a54f22', '#4459a0', '#5a6762'];

  function svgElement(tag, attributes, content) {
    const node = document.createElementNS(svgNamespace, tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    if (content !== undefined) node.textContent = content;
    return node;
  }

  function draw(card, chart) {
    const figure = card.querySelector('[data-chart]');
    if (!chart) {
      figure.hidden = true;
      return;
    }
    const svg = figure.querySelector('svg');
    const caption = figure.querySelector('figcaption');
    const legend = figure.querySelector('.legend');
    const { xmin, xmax, ymin, ymax } = chart;
    const x = value => 61 + 370 * (value - xmin) / (xmax - xmin);
    const y = value => 165 - 144 * (value - ymin) / (ymax - ymin);
    const id = `${card.id}-clip`;
    const clip = svgElement('clipPath', { id });
    clip.append(svgElement('rect', { x: 61, y: 21, width: 370, height: 144 }));
    svg.replaceChildren(svgElement('title', {}, chart.caption));
    svg.append(clip);
    const grid = (x1, y1, x2, y2) => svgElement('line', { x1, y1, x2, y2, stroke: '#d5dfd8' });
    for (const [value, label] of chart.yTicks) {
      svg.append(grid(61, y(value), 431, y(value)));
      svg.append(svgElement('text', { x: 54, y: y(value) + 4, 'text-anchor': 'end' }, label));
    }
    for (const [value, label] of chart.xTicks) {
      svg.append(grid(x(value), 21, x(value), 165));
      svg.append(svgElement('text', { x: x(value), y: 185, 'text-anchor': 'middle' }, label));
    }
    svg.append(svgElement('text', { x: 61, y: 13 }, chart.yLabel));
    svg.append(svgElement('text', { x: 431, y: 207, 'text-anchor': 'end' }, chart.xLabel));
    const traces = svgElement('g', { 'clip-path': `url(#${id})` });
    legend.replaceChildren();
    chart.series.forEach((series, index) => {
      const color = palette[index % palette.length];
      const points = series.points.map(([px, py]) => `${x(px).toFixed(2)},${y(py).toFixed(2)}`);
      traces.append(svgElement('polyline', {
        points: points.join(' '), fill: 'none', stroke: color, 'stroke-width': 2.3,
        'stroke-linejoin': 'round', 'stroke-linecap': 'round', 'stroke-dasharray': series.dash ? '5 4' : 'none',
      }));
      const key = document.createElement('span');
      key.className = 'legend-key';
      key.style.setProperty('--series', color);
      key.textContent = series.name;
      if (series.dash) key.dataset.dash = '';
      legend.append(key);
    });
    svg.append(traces);
    caption.textContent = chart.caption;
    figure.hidden = false;
  }

  function enable(card, calculate) {
    const form = card.querySelector('form');
    const controls = Array.from(form.querySelectorAll('input, select'));
    const readings = Array.from(card.querySelectorAll('[data-result]'));
    const status = card.querySelector('[data-status]');
    const update = () => {
      try {
        const state = Object.fromEntries(controls.map(control => {
          const suffix = control.dataset.unit ? ` ${control.dataset.unit}` : '';
          const display = form.querySelector(`[data-value="${control.name}"]`);
          if (display) display.textContent = control.value + suffix;
          return [control.name, Number(control.value)];
        }));
        const result = calculate(state);
        const values = readings.map(output => {
          const value = result.values[output.dataset.result];
          if (value === undefined || /(?:NaN|Infinity|undefined)/.test(String(value))) {
            throw new Error(`无法计算 ${output.dataset.result}`);
          }
          return value;
        });
        draw(card, result.chart);
        readings.forEach((output, index) => { output.textContent = values[index]; });
        status.textContent = result.status || '';
        return true;
      } catch (error) {
        status.textContent = '当前参数无法计算。可恢复默认值。';
        console.error(card.id, error);
        return false;
      }
    };
    form.addEventListener('input', update);
    // Native reset dispatches the event before restoring the control values.
    form.addEventListener('reset', () => setTimeout(update, 0));
    if (update()) {
      form.hidden = false;
      card.querySelector('[data-static-inputs]').hidden = true;
    }
  }

  for (const card of document.querySelectorAll('[data-model]')) {
    const calculate = window.dialogueModels[card.dataset.model];
    if (typeof calculate === 'function') enable(card, calculate);
    else console.error(`缺少计算模型 ${card.dataset.model}`);
  }
})();
