(() => {
  'use strict';

  const svgNS = 'http://www.w3.org/2000/svg';
  const canvas = document.getElementById('circuit-canvas');
  const wireLayer = document.getElementById('wire-layer');
  const componentLayer = document.getElementById('component-layer');
  const connectionLayer = document.getElementById('connection-layer');
  const ghostLayer = document.getElementById('ghost-layer');
  const toast = document.getElementById('toast');

  const state = {
    components: [],
    wires: [],
    selected: null,
    tool: 'select',
    pendingTerminal: null,
    wireTarget: null,
    nextId: 1,
    dragging: null,
    panning: null
  };

  const wireRoutes = new Map();
  let wireRouteSignature = '';
  const camera = { x: 0, y: 0, width: 1000, height: 650 };
  let spacePressed = false;
  let latestSimulation = null;
  let hasValidSimulation = false;
  let toastTimer;

  const definitions = {
    battery: { name: 'DC source', label: 'V1', value: 9, unit: 'V', valueName: 'Voltage', terminals: 48 },
    resistor: { name: 'Resistor', label: 'R1', value: 220, unit: 'Ω', valueName: 'Resistance', terminals: 72 },
    lamp: { name: 'Lamp', label: 'L1', value: 100, unit: 'Ω', valueName: 'Resistance', terminals: 48 },
    switch: { name: 'Switch', label: 'S1', value: null, unit: '', valueName: '', terminals: 48 },
    ground: { name: 'Ground', label: 'GND', value: null, unit: '', valueName: '', terminals: 0 },
    junction: { name: 'Node', label: 'N', value: null, unit: '', valueName: '', terminals: 0 }
  };

  const GRID = 24;
  const SNAP_RADIUS = 18;
  const COMPONENT_LABEL_DISTANCE = 26;
  const COMPONENT_VALUE_DISTANCE = 38;
  const COMPONENT_VOLTAGE_DISTANCE = 50;

  const byId = (id) => document.getElementById(id);
  const makeSvg = (name, attrs = {}) => {
    const element = document.createElementNS(svgNS, name);
    for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
    return element;
  };
  const terminalId = (component, side) => `${component.id}:${side}`;
  const componentById = (id) => state.components.find((component) => component.id === id);
  const terminalSides = (component) => (component.type === 'ground' || component.type === 'junction') ? ['a'] : ['a', 'b'];
  const snapNode = (point) => ({ x: Math.round(point.x / GRID) * GRID, y: Math.round(point.y / GRID) * GRID });
  const realComponents = () => state.components.filter((component) => component.type !== 'junction');

  function getTerminalPositionFor(component, side, cx = component.x, cy = component.y) {
    const radians = component.rotation * Math.PI / 180;
    const direction = component.type === 'ground'
      ? { x: 0, y: -1 }
      : { x: side === 'a' ? -1 : 1, y: 0 };
    return {
      x: cx + definitions[component.type].terminals * (direction.x * Math.cos(radians) - direction.y * Math.sin(radians)),
      y: cy + definitions[component.type].terminals * (direction.x * Math.sin(radians) + direction.y * Math.cos(radians))
    };
  }

  function getTerminalPosition(id) {
    const [componentId, side] = id.split(':');
    const component = componentById(componentId);
    if (!component) return null;
    return getTerminalPositionFor(component, side);
  }

  function getComponentReadoutOffsets(component) {
    const sinR = Math.abs(Math.sin(component.rotation * Math.PI / 180));
    const sideways = sinR > 0.9;
    const slanted = !sideways && sinR > 0.2;
    const extraOffset = component.type === 'ground' ? 8 : slanted ? 16 : 0;

    if (sideways) {
      return {
        sideways: true,
        label: [26, -8],
        value: [26, 4],
        voltage: [26, 16]
      };
    }

    return {
      sideways: false,
      label: [0, COMPONENT_LABEL_DISTANCE + extraOffset],
      value: [0, COMPONENT_VALUE_DISTANCE + extraOffset],
      voltage: [0, COMPONENT_VOLTAGE_DISTANCE + extraOffset]
    };
  }

  function getComponentVoltageText(component) {
    if (!latestSimulation) return '';
    const branch = latestSimulation.branchRows.find((row) => row.id === component.id);
    if (!branch || branch.voltage === null || !Number.isFinite(branch.voltage)) return '';
    return `${formatNumber(Math.abs(branch.voltage) < 1e-9 ? 0 : Number(branch.voltage.toPrecision(5)))} V`;
  }

  function findComponentSnapCenter(component, rawCenter) {
    let bestCenter = snapNode(rawCenter);
    let bestDist = SNAP_RADIUS;
    let snapTargetPoint = null;

    for (const side of terminalSides(component)) {
      const termPos = getTerminalPositionFor(component, side, rawCenter.x, rawCenter.y);
      for (const other of state.components) {
        if (other.id === component.id) continue;
        for (const otherSide of terminalSides(other)) {
          const otherPos = getTerminalPosition(terminalId(other, otherSide));
          if (!otherPos) continue;
          const dist = Math.hypot(otherPos.x - termPos.x, otherPos.y - termPos.y);
          if (dist < bestDist) {
            bestDist = dist;
            bestCenter = {
              x: rawCenter.x + (otherPos.x - termPos.x),
              y: rawCenter.y + (otherPos.y - termPos.y)
            };
            snapTargetPoint = otherPos;
          }
        }
      }
    }

    if (!snapTargetPoint) {
      for (const side of terminalSides(component)) {
        const termPos = getTerminalPositionFor(component, side, rawCenter.x, rawCenter.y);
        for (const wire of state.wires) {
          if (wire.from.startsWith(`${component.id}:`) || wire.to.startsWith(`${component.id}:`)) continue;
          const pA = getTerminalPosition(wire.from);
          const pB = getTerminalPosition(wire.to);
          if (!pA || !pB) continue;
          const { dist, proj } = window.CircuitSolver.pointToSegmentDist(termPos, pA, pB);
          if (dist < bestDist) {
            bestDist = dist;
            bestCenter = {
              x: rawCenter.x + (proj.x - termPos.x),
              y: rawCenter.y + (proj.y - termPos.y)
            };
            snapTargetPoint = proj;
          }
        }
      }
    }

    return { center: bestCenter, snapPoint: snapTargetPoint };
  }

  function showSnapIndicator(point) {
    if (!point) {
      ghostLayer.querySelectorAll('.snap-ring').forEach((el) => el.remove());
      return;
    }
    let ring = ghostLayer.querySelector('.snap-ring');
    if (!ring) {
      ring = makeSvg('circle', { r: 7, class: 'wire-preview-end snap-ring' });
      ghostLayer.append(ring);
    }
    ring.setAttribute('cx', point.x);
    ring.setAttribute('cy', point.y);
  }

  function attachComponentToWires(component) {
    let attached = false;
    for (const side of terminalSides(component)) {
      const termId = terminalId(component, side);
      const termPos = getTerminalPosition(termId);
      if (!termPos) continue;

      const snapshotWires = [...state.wires];
      for (const wire of snapshotWires) {
        if (wire.from === termId || wire.to === termId) continue;
        const pA = getTerminalPosition(wire.from);
        const pB = getTerminalPosition(wire.to);
        if (!pA || !pB) continue;

        const { dist, proj } = window.CircuitSolver.pointToSegmentDist(termPos, pA, pB);
        if (dist < 4) {
          const distA = Math.hypot(proj.x - pA.x, proj.y - pA.y);
          const distB = Math.hypot(proj.x - pB.x, proj.y - pB.y);
          if (distA < 4) {
            if (!state.wires.some((w) => (w.from === termId && w.to === wire.from) || (w.from === wire.from && w.to === termId))) {
              state.wires.push({ id: `w${state.nextId++}`, from: termId, to: wire.from });
              attached = true;
            }
          } else if (distB < 4) {
            if (!state.wires.some((w) => (w.from === termId && w.to === wire.to) || (w.from === wire.to && w.to === termId))) {
              state.wires.push({ id: `w${state.nextId++}`, from: termId, to: wire.to });
              attached = true;
            }
          } else {
            state.wires = state.wires.filter((w) => w.id !== wire.id);
            state.wires.push(
              { id: `w${state.nextId++}`, from: wire.from, to: termId },
              { id: `w${state.nextId++}`, from: termId, to: wire.to }
            );
            attached = true;
          }
          break;
        }
      }
    }
    return attached;
  }

  function pruneJunctions() {
    const used = new Set(state.wires.flatMap((wire) => [wire.from, wire.to]));
    if (state.pendingTerminal) used.add(state.pendingTerminal);
    state.components = state.components.filter((component) => component.type !== 'junction' || used.has(`${component.id}:a`));
  }

  function addJunction(x, y) {
    const junction = { id: `c${state.nextId++}`, type: 'junction', x, y, rotation: 0, label: 'N', value: null, closed: true };
    state.components.push(junction);
    return junction;
  }

  function nodeTerminalAt(point) {
    for (const component of state.components) {
      for (const side of terminalSides(component)) {
        const id = terminalId(component, side);
        const position = getTerminalPosition(id);
        if (position && Math.hypot(position.x - point.x, position.y - point.y) < 6) return id;
      }
    }
    return terminalId(addJunction(point.x, point.y), 'a');
  }

  function findClosestWirePoint(point, maxDist = 12) {
    let best = null;
    let bestDist = maxDist;
    for (const wire of state.wires) {
      const pA = getTerminalPosition(wire.from);
      const pB = getTerminalPosition(wire.to);
      if (!pA || !pB) continue;
      const { dist, proj } = window.CircuitSolver.pointToSegmentDist(point, pA, pB);
      if (dist < bestDist) {
        bestDist = dist;
        best = { wire, point: proj };
      }
    }
    return best;
  }

  function wireNodeClick(id) {
    if (!state.pendingTerminal) {
      state.pendingTerminal = id;
      byId('wire-instruction-text').textContent = 'Click another node or any point on a wire to connect';
      renderComponents();
      renderWirePreview(getTerminalPosition(id));
      return;
    }
    addWire(state.pendingTerminal, id);
  }

  function showToast(message) {
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 2200);
  }

  function addComponent(type, x, y, rotation = 0, overrides = {}) {
    const definition = definitions[type];
    const component = {
      id: `c${state.nextId++}`,
      type,
      x,
      y,
      rotation,
      label: overrides.label || `${definition.label}${state.components.filter((item) => item.type === type).length + 1}`,
      value: overrides.value ?? definition.value,
      closed: overrides.closed ?? true
    };
    state.components.push(component);
    selectComponent(component.id);
    render();
    return component;
  }

  function addWire(from, to) {
    if (from === to) {
      showToast('Choose a different node for the other end.');
      return;
    }
    if (state.wires.some((wire) => (wire.from === from && wire.to === to) || (wire.from === to && wire.to === from))) {
      showToast('Those nodes are already connected.');
      return;
    }
    state.wires.push({ id: `w${state.nextId++}`, from, to });
    state.selected = null;
    setTool('select');
    render();
    updateInspector();
    invalidateSimulation();
  }

  function addComponentSymbol(group, component) {
    const offsets = getComponentReadoutOffsets(component);

    const label = makeSvg('text', {
      x: 0,
      y: 0,
      class: 'component-label',
      transform: `rotate(${-component.rotation}) translate(${offsets.label[0]} ${offsets.label[1]})`
    });
    if (offsets.sideways) label.style.textAnchor = 'start';
    label.textContent = component.label;

    const value = makeSvg('text', {
      x: 0,
      y: 0,
      class: 'component-value',
      transform: `rotate(${-component.rotation}) translate(${offsets.value[0]} ${offsets.value[1]})`
    });
    if (offsets.sideways) value.style.textAnchor = 'start';
    if (component.type === 'battery') value.textContent = `${formatNumber(component.value)} V`;
    if (component.type === 'resistor' || component.type === 'lamp') value.textContent = `${formatNumber(component.value)} Ω`;
    if (component.type === 'switch') value.textContent = component.closed ? 'closed' : 'open';

    const voltageText = getComponentVoltageText(component);
    const voltageLabel = makeSvg('text', {
      x: 0,
      y: 0,
      class: 'component-value',
      transform: `rotate(${-component.rotation}) translate(${offsets.voltage[0]} ${offsets.voltage[1]})`
    });
    if (offsets.sideways) voltageLabel.style.textAnchor = 'start';
    voltageLabel.textContent = voltageText ? `V = ${voltageText}` : '';

    const symbol = makeSvg('g', { class: `component-symbol${component.type === 'lamp' ? ' accent' : ''}` });

    if (component.type === 'battery') {
      symbol.append(makeSvg('line', { x1: -48, y1: 0, x2: -10, y2: 0 }));
      symbol.append(makeSvg('line', { x1: 10, y1: 0, x2: 48, y2: 0 }));
      symbol.append(makeSvg('line', { x1: -5, y1: -13, x2: -5, y2: 13 }));
      symbol.append(makeSvg('line', { x1: 5, y1: -21, x2: 5, y2: 21 }));
      const minus = makeSvg('text', { x: -28, y: -10, fill: '#9eabb5', stroke: 'none', 'font-size': 10, 'text-anchor': 'middle' });
      minus.textContent = '−';
      const plus = makeSvg('text', { x: 28, y: -10, fill: '#9eabb5', stroke: 'none', 'font-size': 10, 'text-anchor': 'middle' });
      plus.textContent = '+';
      symbol.append(minus, plus);
    } else if (component.type === 'resistor') {
      symbol.append(makeSvg('line', { x1: -72, y1: 0, x2: -18, y2: 0 }));
      symbol.append(makeSvg('path', { d: 'M -18 0 L -15 -7 L -9 7 L -3 -7 L 3 7 L 9 -7 L 15 7 L 18 0' }));
      symbol.append(makeSvg('line', { x1: 18, y1: 0, x2: 72, y2: 0 }));
    } else if (component.type === 'lamp') {
      symbol.append(makeSvg('line', { x1: -48, y1: 0, x2: -20, y2: 0 }));
      symbol.append(makeSvg('circle', { cx: 0, cy: 0, r: 20 }));
      symbol.append(makeSvg('line', { x1: 20, y1: 0, x2: 48, y2: 0 }));
      symbol.append(makeSvg('line', { x1: -8, y1: -8, x2: 8, y2: 8 }));
      symbol.append(makeSvg('line', { x1: -8, y1: 8, x2: 8, y2: -8 }));
    } else if (component.type === 'ground') {
      symbol.append(
        makeSvg('line', { x1: 0, y1: 0, x2: 0, y2: 8 }),
        makeSvg('line', { x1: -13, y1: 8, x2: 13, y2: 8 }),
        makeSvg('line', { x1: -8, y1: 14, x2: 8, y2: 14 }),
        makeSvg('line', { x1: -3, y1: 20, x2: 3, y2: 20 })
      );
    } else {
      symbol.append(makeSvg('line', { x1: -48, y1: 0, x2: -10, y2: 0 }));
      symbol.append(makeSvg('line', { x1: 10, y1: 0, x2: 48, y2: 0 }));
      symbol.append(makeSvg('circle', { cx: -10, cy: 0, r: 2.4, fill: '#65e2bd' }));
      symbol.append(makeSvg('circle', { cx: 10, cy: 0, r: 2.4, fill: '#65e2bd' }));
      symbol.append(makeSvg('line', {
        x1: -10, y1: 0, x2: component.closed ? 10 : 7, y2: component.closed ? 0 : -14,
        class: 'switch-arm'
      }));
    }

    group.append(symbol, label, value, voltageLabel);
    if (component.type === 'switch') symbol.style.cursor = 'pointer';
  }

  function renderComponents() {
    componentLayer.replaceChildren();
    connectionLayer.replaceChildren();
    const links = window.CircuitSolver.getConnectivityLinks(state, getTerminalPosition, terminalSides, terminalId);
    const connectedTerminals = new Set(links.flat());

    for (const component of state.components) {
      if (component.type === 'junction') {
        const id = terminalId(component, 'a');
        const terminal = makeSvg('circle', {
          cx: component.x,
          cy: component.y,
          r: state.tool === 'wire' ? 6 : 4.2,
          class: `terminal node-dot${connectedTerminals.has(id) ? ' connected' : ''}${state.pendingTerminal === id ? ' pending' : ''}`,
          'data-terminal': id
        });
        terminal.addEventListener('click', onTerminalClick);
        connectionLayer.append(terminal);
        continue;
      }

      const group = makeSvg('g', {
        class: `component${state.selected === component.id ? ' selected' : ''}`,
        transform: `translate(${component.x} ${component.y}) rotate(${component.rotation})`,
        'data-id': component.id
      });

      const isGround = component.type === 'ground';
      const outline = makeSvg('rect', {
        class: 'selection-outline',
        x: isGround ? -24 : -(definitions[component.type].terminals + 11),
        y: isGround ? -8 : -27,
        width: isGround ? 48 : (definitions[component.type].terminals + 11) * 2,
        height: isGround ? 56 : 86,
        rx: 5,
        fill: 'transparent',
        stroke: 'transparent',
        'stroke-width': 1.2
      });
      group.append(outline);
      addComponentSymbol(group, component);

      group.addEventListener('pointerdown', onComponentPointerDown);
      group.addEventListener('click', (event) => {
        if (state.tool === 'wire') return;
        event.stopPropagation();
        selectComponent(component.id);
      });
      group.addEventListener('dblclick', (event) => {
        if (component.type !== 'switch') return;
        event.stopPropagation();
        component.closed = !component.closed;
        render();
        updateInspector();
        invalidateSimulation();
      });
      componentLayer.append(group);

      for (const side of terminalSides(component)) {
        const tid = terminalId(component, side);
        const point = getTerminalPosition(tid);
        const terminal = makeSvg('circle', {
          cx: point.x,
          cy: point.y,
          r: state.tool === 'wire' ? 7 : 5.2,
          class: `terminal${connectedTerminals.has(tid) ? ' connected' : ''}${state.pendingTerminal === tid ? ' pending' : ''}`,
          'data-terminal': tid
        });
        terminal.addEventListener('click', onTerminalClick);
        connectionLayer.append(terminal);
      }
    }
  }

  function routePath(start, end) {
    return `M ${start.x} ${start.y} L ${end.x} ${end.y}`;
  }

  function renderWirePreview(end) {
    const start = getTerminalPosition(state.pendingTerminal);
    if (!start) return;
    let path = ghostLayer.querySelector('.wire-preview');
    let endpoint = ghostLayer.querySelector('.wire-preview-end');
    if (!path || !endpoint) {
      path = makeSvg('path', { class: 'wire-preview' });
      endpoint = makeSvg('circle', { r: 5, class: 'wire-preview-end' });
      ghostLayer.replaceChildren(path, endpoint);
    }
    path.setAttribute('d', routePath(start, end));
    endpoint.setAttribute('cx', end.x);
    endpoint.setAttribute('cy', end.y);
  }

  function clearWireTarget() {
    state.wireTarget?.classList.remove('target');
    state.wireTarget = null;
  }

  function renderWires() {
    wireLayer.replaceChildren();
    const signature = JSON.stringify([
      state.components.map(({ id, x, y, rotation }) => [id, x, y, rotation]),
      state.wires.map(({ id, from, to }) => [id, from, to])
    ]);
    if (signature !== wireRouteSignature || wireRoutes.size !== state.wires.length) {
      wireRoutes.clear();
      wireRouteSignature = signature;
      if (!state.wires.length) return;
      state.wires.forEach((wire) => {
        const from = getTerminalPosition(wire.from);
        const to = getTerminalPosition(wire.to);
        if (from && to) {
          wireRoutes.set(wire.id, { points: [from, to], terminals: [wire.from, wire.to], path: routePath(from, to) });
        }
      });
    }

    state.wires.forEach((wire) => {
      const route = wireRoutes.get(wire.id);
      if (!route) return;
      const underlay = makeSvg('path', { d: route.path, class: 'wire-underlay', 'data-wire': wire.id });
      const path = makeSvg('path', { d: route.path, class: 'wire-hit', 'data-wire': wire.id });
      path.addEventListener('click', (event) => {
        event.stopPropagation();
        if (state.tool === 'wire') {
          const clickPt = clientToSvg(event);
          const id = splitWireAt(wire, clickPt);
          render();
          wireNodeClick(id);
          return;
        }
        state.selected = wire.id;
        updateInspector();
        render();
      });
      wireLayer.append(underlay, path, makeSvg('path', {
        d: route.path,
        class: `wire${state.selected === wire.id ? ' selected' : ''}`,
        'data-wire': wire.id
      }));
    });
    renderJoints();
    renderWireArrows();
  }

  function renderJoints() {
    wireLayer.querySelectorAll('.wire-joint').forEach((joint) => joint.remove());
    const degree = new Map();
    for (const wire of state.wires) {
      for (const id of [wire.from, wire.to]) degree.set(id, (degree.get(id) || 0) + 1);
    }
    for (const [id, count] of degree) {
      const component = componentById(id.split(':')[0]);
      if (!component || count < (component.type === 'junction' ? 3 : 2)) continue;
      const point = getTerminalPosition(id);
      if (point) {
        wireLayer.append(makeSvg('circle', { cx: point.x, cy: point.y, r: 5.5, class: 'wire-joint' }));
      }
    }
  }

  function renderWireArrows() {
    wireLayer.querySelectorAll('.wire-arrow').forEach((arrow) => arrow.remove());
    if (!latestSimulation) return;
    const currents = window.CircuitSolver.computeWireCurrents(
      { state, getTerminalPosition, terminalSides, terminalId },
      latestSimulation.branchRows
    );
    if (!currents) return;

    for (const wire of state.wires) {
      const amount = currents.get(wire.id);
      if (!amount || Math.abs(amount) < 1e-9) continue;
      const from = getTerminalPosition(wire.from);
      const to = getTerminalPosition(wire.to);
      if (!from || !to) continue;
      const start = amount > 0 ? from : to;
      const end = amount > 0 ? to : from;
      const length = Math.hypot(end.x - start.x, end.y - start.y);
      if (length < 36) continue;
      const angle = Math.atan2(end.y - start.y, end.x - start.x) * 180 / Math.PI;
      const midX = (start.x + end.x) / 2;
      const midY = (start.y + end.y) / 2;
      wireLayer.append(makeSvg('path', {
        d: 'M -6.5 -5.5 L 6.5 0 L -6.5 5.5 Z',
        class: 'wire-arrow',
        transform: `translate(${midX} ${midY}) rotate(${angle})`
      }));
    }
  }

  function splitWireAt(wire, point) {
    const a = getTerminalPosition(wire.from);
    const b = getTerminalPosition(wire.to);
    const { proj } = window.CircuitSolver.pointToSegmentDist(point, a, b);
    const snapped = snapNode(proj);
    const spot = Math.hypot(snapped.x - proj.x, snapped.y - proj.y) < 10
      ? window.CircuitSolver.pointToSegmentDist(snapped, a, b).proj
      : proj;

    if (Math.hypot(spot.x - a.x, spot.y - a.y) < 4) return wire.from;
    if (Math.hypot(spot.x - b.x, spot.y - b.y) < 4) return wire.to;

    const id = terminalId(addJunction(spot.x, spot.y), 'a');
    state.wires = state.wires.filter((item) => item.id !== wire.id);
    state.wires.push(
      { id: `w${state.nextId++}`, from: wire.from, to: id },
      { id: `w${state.nextId++}`, from: id, to: wire.to }
    );
    invalidateSimulation();
    return id;
  }

  function renderCamera() {
    canvas.setAttribute('viewBox', `${camera.x} ${camera.y} ${camera.width} ${camera.height}`);
    const background = canvas.querySelector('.canvas-background');
    background.setAttribute('x', camera.x - camera.width);
    background.setAttribute('y', camera.y - camera.height);
    background.setAttribute('width', camera.width * 3);
    background.setAttribute('height', camera.height * 3);
  }

  function render() {
    renderCamera();
    renderWires();
    renderComponents();
    updateCounts();
    if (latestSimulation) renderSimulation(latestSimulation);
  }

  function updateCounts() {
    const componentCount = realComponents().length;
    const wireCount = state.wires.length;
    byId('component-count').textContent = `${componentCount} component${componentCount === 1 ? '' : 's'} · ${wireCount} wire${wireCount === 1 ? '' : 's'}`;
  }

  function selectComponent(id) {
    state.selected = id;
    updateInspector();
    render();
  }

  function updateInspector() {
    const component = componentById(state.selected);
    const wire = state.wires.find((item) => item.id === state.selected);
    const isWire = Boolean(wire);
    byId('empty-inspector').classList.toggle('hidden', Boolean(component || isWire));
    byId('component-inspector').classList.toggle('hidden', !component);
    byId('wire-inspector').classList.toggle('hidden', !wire);
    if (!component) return;
    const definition = definitions[component.type];
    byId('selected-title').textContent = definition.name;
    const selectedIcon = byId('selected-icon');
    selectedIcon.replaceChildren();
    if (component.type === 'resistor') {
      const resistorIcon = makeSvg('svg', { viewBox: '0 0 32 20', class: 'resistor-icon', 'aria-hidden': 'true' });
      resistorIcon.append(makeSvg('path', { d: 'M1 10h6l3-6 4 12 4-12 4 12 4-6h5' }));
      selectedIcon.append(resistorIcon);
    } else if (component.type === 'ground') {
      const groundIcon = makeSvg('svg', { viewBox: '0 0 24 28', class: 'ground-icon-svg', 'aria-hidden': 'true' });
      groundIcon.append(makeSvg('path', { d: 'M12 1v12M4 13h16M7 18h10M10 23h4' }));
      selectedIcon.append(groundIcon);
    } else {
      selectedIcon.textContent = ({ battery: '⊖', lamp: '✳', switch: '⌁' })[component.type];
    }
    byId('component-label').value = component.label;
    byId('value-field').classList.toggle('hidden', component.type === 'switch' || component.type === 'ground');
    byId('switch-field').classList.toggle('hidden', component.type !== 'switch');
    byId('value-label').textContent = definition.valueName;
    byId('component-value').value = component.value ?? '';
    byId('value-unit').textContent = definition.unit;
    byId('switch-toggle').classList.toggle('is-open', !component.closed);
    byId('switch-state-label').textContent = component.closed ? 'Closed' : 'Open';
    byId('property-note').textContent = component.type === 'battery'
      ? 'Terminal a is negative (−); terminal b is positive (+).'
      : component.type === 'ground'
        ? 'Connect this terminal to the circuit to provide its 0 V reference.'
        : 'Drag on the canvas to reposition. Use R to rotate.';
  }

  function setTool(tool) {
    state.tool = tool;
    state.pendingTerminal = null;
    pruneJunctions();
    ghostLayer.replaceChildren();
    clearWireTarget();
    byId('wire-instruction-text').textContent = 'Click two grid nodes or any wire point to draw a wire';
    byId('select-tool').classList.toggle('active', tool === 'select');
    byId('wire-tool').classList.toggle('active', tool === 'wire');
    byId('wire-instruction').classList.toggle('hidden', tool !== 'wire');
    byId('canvas-section').classList.toggle('wire-mode', tool === 'wire');
    renderComponents();
  }

  function invalidateSimulation() {
    const hadSimulation = hasValidSimulation || Boolean(latestSimulation);
    latestSimulation = null;
    hasValidSimulation = false;
    byId('node-label-layer').replaceChildren();
    byId('sim-indicator').className = 'sim-indicator';
    byId('sim-result').classList.add('hidden');
    byId('sim-message').className = 'sim-message';
    byId('sim-message').textContent = 'Circuit changed. Run the simulation to update results.';
    byId('properties-tab').classList.add('active');
    byId('results-tab').classList.remove('active');
    byId('properties-tab').setAttribute('aria-pressed', 'true');
    byId('results-tab').setAttribute('aria-pressed', 'false');
    componentLayer.querySelectorAll('.component-symbol.accent circle').forEach((circle) => {
      circle.style.filter = '';
    });
    componentLayer.querySelectorAll('.current-flow-dot').forEach((dot) => dot.remove());
    wireLayer.querySelectorAll('.wire.current-flow').forEach((wire) => wire.classList.remove('current-flow'));
    wireLayer.querySelectorAll('.wire-arrow').forEach((arrow) => arrow.remove());
    resetCurrentGraph();
    if (hadSimulation) renderComponents();
  }

  function clientToSvg(event) {
    const point = canvas.createSVGPoint();
    point.x = event.clientX;
    point.y = event.clientY;
    return point.matrixTransform(canvas.getScreenCTM().inverse());
  }

  function onComponentPointerDown(event) {
    if (state.tool !== 'select' || event.button !== 0 || spacePressed) return;
    const group = event.currentTarget;
    const component = componentById(group.dataset.id);
    if (!component) return;
    event.stopPropagation();
    canvas.setPointerCapture(event.pointerId);
    const point = clientToSvg(event);
    state.dragging = {
      id: component.id,
      pointerId: event.pointerId,
      dx: component.x - point.x,
      dy: component.y - point.y,
      targetX: component.x,
      targetY: component.y,
      snapPoint: null,
      framePending: false,
      moved: false
    };
    selectComponent(component.id);
  }

  function applyDraggedPosition(dragging) {
    const component = componentById(dragging.id);
    if (!component) return;
    showSnapIndicator(dragging.snapPoint);
    if (component.x === dragging.targetX && component.y === dragging.targetY) return;
    if (!dragging.moved) invalidateSimulation();
    dragging.moved = true;
    component.x = dragging.targetX;
    component.y = dragging.targetY;
    updateDraggedComponent(component);
  }

  function updateDraggedComponent(component) {
    const group = componentLayer.querySelector(`[data-id="${component.id}"]`);
    if (group) group.setAttribute('transform', `translate(${component.x} ${component.y}) rotate(${component.rotation})`);
    for (const side of terminalSides(component)) {
      const id = terminalId(component, side);
      const point = getTerminalPosition(id);
      const terminal = connectionLayer.querySelector(`[data-terminal="${id}"]`);
      if (terminal && point) {
        terminal.setAttribute('cx', point.x);
        terminal.setAttribute('cy', point.y);
      }
    }
    state.wires.forEach((wire) => {
      if (!wire.from.startsWith(`${component.id}:`) && !wire.to.startsWith(`${component.id}:`)) return;
      const start = getTerminalPosition(wire.from);
      const end = getTerminalPosition(wire.to);
      if (!start || !end) return;
      const path = routePath(start, end);
      wireRoutes.delete(wire.id);
      wireLayer.querySelectorAll(`[data-wire="${wire.id}"]`).forEach((wirePath) => wirePath.setAttribute('d', path));
    });
    renderJoints();
    renderWireArrows();
  }

  canvas.addEventListener('pointermove', (event) => {
    if (state.panning && state.panning.pointerId === event.pointerId) {
      const bounds = canvas.getBoundingClientRect();
      camera.x = state.panning.x - (event.clientX - state.panning.clientX) * camera.width / bounds.width;
      camera.y = state.panning.y - (event.clientY - state.panning.clientY) * camera.height / bounds.height;
      renderCamera();
      return;
    }
    if (state.tool === 'wire' && !state.pendingTerminal) {
      const hoveredTerminal = document.elementFromPoint(event.clientX, event.clientY)?.closest('.terminal');
      if (hoveredTerminal) {
        const node = getTerminalPosition(hoveredTerminal.dataset.terminal);
        ghostLayer.replaceChildren(makeSvg('circle', { cx: node.x, cy: node.y, r: 5.5, class: 'wire-preview-end' }));
        return;
      }
      const svgPt = clientToSvg(event);
      const wireHit = findClosestWirePoint(svgPt, 12);
      const node = wireHit ? wireHit.point : snapNode(svgPt);
      ghostLayer.replaceChildren(makeSvg('circle', { cx: node.x, cy: node.y, r: 5, class: 'wire-preview-end' }));
      return;
    }
    if (state.tool === 'wire' && state.pendingTerminal) {
      const hovered = document.elementFromPoint(event.clientX, event.clientY)?.closest('.terminal');
      clearWireTarget();
      const targetId = hovered?.dataset.terminal;
      const target = targetId && targetId !== state.pendingTerminal ? getTerminalPosition(targetId) : null;
      if (target) {
        hovered.classList.add('target');
        state.wireTarget = hovered;
        renderWirePreview(target);
        return;
      }
      const svgPt = clientToSvg(event);
      const wireHit = findClosestWirePoint(svgPt, 12);
      renderWirePreview(wireHit ? wireHit.point : snapNode(svgPt));
      return;
    }
    if (!state.dragging || state.dragging.pointerId !== event.pointerId) return;
    const point = clientToSvg(event);
    const dragging = state.dragging;
    const rawCenter = { x: point.x + dragging.dx, y: point.y + dragging.dy };
    const comp = componentById(dragging.id);
    if (!comp) return;
    const { center, snapPoint } = findComponentSnapCenter(comp, rawCenter);
    dragging.targetX = center.x;
    dragging.targetY = center.y;
    dragging.snapPoint = snapPoint;
    if (!dragging.framePending) {
      dragging.framePending = true;
      requestAnimationFrame(() => {
        if (state.dragging !== dragging) return;
        dragging.framePending = false;
        applyDraggedPosition(dragging);
      });
    }
  });

  function finishPointerAction(event) {
    if (state.dragging && state.dragging.pointerId === event.pointerId) {
      const dragging = state.dragging;
      applyDraggedPosition(dragging);
      showSnapIndicator(null);
      const component = componentById(dragging.id);
      if (dragging.moved && component) {
        attachComponentToWires(component);
        render();
      }
      state.dragging = null;
    }
    if (state.panning && state.panning.pointerId === event.pointerId) {
      state.panning = null;
      byId('canvas-section').classList.remove('is-panning');
    }
  }

  canvas.addEventListener('pointerup', finishPointerAction);
  canvas.addEventListener('pointercancel', finishPointerAction);
  canvas.addEventListener('pointerleave', clearWireTarget);
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 1 && event.button !== 2 && !spacePressed) return;
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    byId('canvas-section').classList.add('is-panning');
    state.panning = {
      pointerId: event.pointerId,
      clientX: event.clientX,
      clientY: event.clientY,
      x: camera.x,
      y: camera.y
    };
  });
  canvas.addEventListener('contextmenu', (event) => event.preventDefault());
  canvas.addEventListener('wheel', (event) => {
    event.preventDefault();
    const pointer = clientToSvg(event);
    const width = Math.max(550, Math.min(1800, camera.width * (event.deltaY < 0 ? 0.9 : 1.1)));
    const height = width * 0.65;
    const xRatio = (pointer.x - camera.x) / camera.width;
    const yRatio = (pointer.y - camera.y) / camera.height;
    camera.x = pointer.x - xRatio * width;
    camera.y = pointer.y - yRatio * height;
    camera.width = width;
    camera.height = height;
    document.querySelector('.zoom-label').textContent = `${Math.round(1000 / width * 100)}%`;
    renderCamera();
  }, { passive: false });

  function onTerminalClick(event) {
    event.stopPropagation();
    if (state.tool !== 'wire') {
      const id = event.currentTarget.dataset.terminal;
      const component = componentById(id.split(':')[0]);
      if (component && component.type !== 'junction') selectComponent(component.id);
      return;
    }
    wireNodeClick(event.currentTarget.dataset.terminal);
  }

  canvas.addEventListener('click', (event) => {
    if (state.tool === 'wire' && !event.target.closest('.terminal') && !event.target.closest('.component') && !event.target.closest('.wire-hit')) {
      const svgPt = clientToSvg(event);
      const wireHit = findClosestWirePoint(svgPt, 12);
      if (wireHit) {
        const id = splitWireAt(wireHit.wire, wireHit.point);
        render();
        wireNodeClick(id);
        return;
      }
      wireNodeClick(nodeTerminalAt(snapNode(svgPt)));
      return;
    }
    if (event.target.closest('.component') || event.target.closest('.terminal') || event.target.closest('.wire') || event.target.closest('.wire-hit')) return;
    state.selected = null;
    updateInspector();
    render();
  });

  function addFromButton(type) {
    const offsets = { battery: [-200, 0], resistor: [0, -120], lamp: [0, 120], switch: [200, 0], ground: [-280, 0] };
    const center = { x: camera.x + camera.width / 2, y: camera.y + camera.height / 2 };
    const [dx, dy] = offsets[type];
    const sameType = state.components.filter((item) => item.type === type).length;
    setTool('select');
    const spot = snapNode({ x: center.x + dx + sameType * 24, y: center.y + dy + sameType * 24 });
    const comp = addComponent(type, spot.x, spot.y, 0);
    attachComponentToWires(comp);
    render();
    invalidateSimulation();
  }

  document.querySelectorAll('[data-add]').forEach((button) => {
    button.addEventListener('click', () => addFromButton(button.dataset.add));
  });
  byId('select-tool').addEventListener('click', () => setTool('select'));
  byId('wire-tool').addEventListener('click', () => setTool('wire'));
  byId('cancel-wire').addEventListener('click', () => setTool('select'));

  function rotateSelected() {
    const component = componentById(state.selected);
    if (!component) return;
    component.rotation = (component.rotation + 45) % 360;
    attachComponentToWires(component);
    render();
    invalidateSimulation();
  }

  function deleteSelected() {
    if (!state.selected) return;
    if (state.selected.startsWith('w')) {
      state.wires = state.wires.filter((wire) => wire.id !== state.selected);
    } else {
      state.components = state.components.filter((component) => component.id !== state.selected);
      state.wires = state.wires.filter((wire) => !wire.from.startsWith(`${state.selected}:`) && !wire.to.startsWith(`${state.selected}:`));
    }
    state.selected = null;
    pruneJunctions();
    updateInspector();
    render();
    invalidateSimulation();
  }

  byId('rotate-button').addEventListener('click', rotateSelected);
  byId('delete-button').addEventListener('click', deleteSelected);
  byId('inspector-delete').addEventListener('click', deleteSelected);
  byId('wire-delete').addEventListener('click', deleteSelected);

  byId('switch-toggle').addEventListener('click', () => {
    const component = componentById(state.selected);
    if (!component || component.type !== 'switch') return;
    component.closed = !component.closed;
    render();
    updateInspector();
    invalidateSimulation();
  });

  byId('component-label').addEventListener('input', (event) => {
    const component = componentById(state.selected);
    if (!component) return;
    component.label = event.target.value || definitions[component.type].label;
    render();
  });
  byId('component-label').addEventListener('change', invalidateSimulation);
  byId('component-value').addEventListener('change', (event) => {
    const component = componentById(state.selected);
    if (!component) return;
    const value = Number(event.target.value);
    if (!Number.isFinite(value) || value <= 0) {
      event.target.value = component.value;
      showToast('Enter a value greater than zero.');
      return;
    }
    component.value = value;
    render();
    invalidateSimulation();
  });

  document.addEventListener('keydown', (event) => {
    const target = event.target;
    const isControl = target instanceof Element && target.closest('button, input, textarea, select, [contenteditable="true"]');
    if (event.code === 'Space' && !isControl) {
      event.preventDefault();
      spacePressed = true;
      return;
    }
    if (isControl) {
      if (event.key === 'Escape' && target.matches('input, textarea')) target.blur();
      return;
    }
    if (event.key === 'Escape') setTool('select');
    if (event.key === 'Delete' || event.key === 'Backspace') deleteSelected();
    if (event.key.toLowerCase() === 'r' && !event.metaKey && !event.ctrlKey) rotateSelected();
    if (event.key.toLowerCase() === 'v') setTool('select');
    if (event.key.toLowerCase() === 'w') setTool('wire');
    if (event.key.toLowerCase() === 'b') addFromButton('battery');
    if (event.key.toLowerCase() === 'l') addFromButton('lamp');
    if (event.key.toLowerCase() === 's') addFromButton('switch');
    if (event.key.toLowerCase() === 'g') addFromButton('ground');
    if (event.key.toLowerCase() === 'r' && !state.selected) addFromButton('resistor');
  });
  document.addEventListener('keyup', (event) => {
    if (event.code === 'Space') spacePressed = false;
  });
  window.addEventListener('blur', () => { spacePressed = false; });

  function formatNumber(value) {
    if (!Number.isFinite(value)) return '∞';
    return Number(value.toPrecision(6)).toString();
  }
  function formatVoltage(value) {
    if (value === null) return 'Undetermined';
    return `${formatNumber(Math.abs(value) < 1e-9 ? 0 : Number(value.toPrecision(5)))} V`;
  }
  function formatCurrent(amps) {
    if (amps >= 1) return `${formatNumber(amps)} A`;
    if (amps >= 0.001) return `${formatNumber(amps * 1000)} mA`;
    return `${formatNumber(amps * 1e6)} μA`;
  }
  function formatSignedCurrent(amps) {
    if (amps === null) return 'Undetermined';
    return `${amps < 0 ? '−' : ''}${formatCurrent(Math.abs(amps))}`;
  }

  function renderAnalysisRows(elementId, rows, getLabel, getValue) {
    const list = byId(elementId);
    list.replaceChildren();
    for (const row of rows) {
      const wrapper = document.createElement('div');
      const label = document.createElement('dt');
      const value = document.createElement('dd');
      label.textContent = getLabel(row);
      value.textContent = getValue(row);
      wrapper.append(label, value);
      list.append(wrapper);
    }
  }

  function renderNodeLabels(rows) {
    const layer = byId('node-label-layer');
    layer.replaceChildren();
    const placedBoxes = [];

    for (const node of rows) {
      const point = getTerminalPosition(node.terminals[0]);
      if (!point) continue;

      const width = Math.max(36, node.name.length * 7 + 12);
      const height = 18;
      const gap = 22;

      const candidates = [
        { dx: 0, dy: -gap },
        { dx: width * 0.65 + 10, dy: -gap * 0.75 },
        { dx: -(width * 0.65 + 10), dy: -gap * 0.75 },
        { dx: 0, dy: gap },
        { dx: width * 0.65 + 10, dy: gap * 0.75 },
        { dx: -(width * 0.65 + 10), dy: gap * 0.75 }
      ];

      let chosen = candidates[0];
      for (const cand of candidates) {
        const cx = point.x + cand.dx;
        const cy = point.y + cand.dy;
        const box = {
          left: cx - width / 2 - 4,
          right: cx + width / 2 + 4,
          top: cy - height / 2 - 4,
          bottom: cy + height / 2 + 4
        };
        const overlaps = placedBoxes.some((b) =>
          !(box.right < b.left || box.left > b.right || box.bottom < b.top || box.top > b.bottom)
        );
        if (!overlaps) {
          chosen = cand;
          break;
        }
      }

      const x = point.x + chosen.dx;
      const y = point.y + chosen.dy;
      placedBoxes.push({
        left: x - width / 2,
        right: x + width / 2,
        top: y - height / 2,
        bottom: y + height / 2
      });

      const angle = Math.atan2(y - point.y, x - point.x);
      const lineStart = { x: point.x + Math.cos(angle) * 6, y: point.y + Math.sin(angle) * 6 };
      const lineEnd = { x: x - Math.cos(angle) * (height * 0.45), y: y - Math.sin(angle) * (height * 0.45) };

      const label = makeSvg('g', { class: 'node-label' });
      label.append(makeSvg('line', {
        x1: lineStart.x,
        y1: lineStart.y,
        x2: lineEnd.x,
        y2: lineEnd.y,
        stroke: '#50c49b',
        'stroke-width': 1,
        'stroke-dasharray': '2 2',
        opacity: 0.75
      }));

      const badge = makeSvg('g', { transform: `translate(${x} ${y})` });
      badge.append(makeSvg('rect', {
        x: -width / 2,
        y: -height / 2,
        width,
        height,
        rx: 4
      }));
      const text = makeSvg('text', { x: 0, y: 4 });
      text.textContent = node.name;
      const title = makeSvg('title');
      title.textContent = `${node.name}: ${formatVoltage(node.voltage)} · ${node.members.join(', ')}`;
      badge.append(text, title);
      label.append(badge);
      layer.append(label);
    }
  }

  function resetCurrentGraph() {
    byId('current-graph-layer').replaceChildren();
    byId('current-graph').classList.add('hidden');
    byId('graph-empty').classList.remove('hidden');
    byId('graph-empty').textContent = 'Run the simulation to plot component currents.';
    byId('current-graph-caption').classList.add('hidden');
  }

  function renderCurrentGraph(branchRows) {
    const graph = byId('current-graph');
    const layer = byId('current-graph-layer');
    const empty = byId('graph-empty');
    layer.replaceChildren();
    if (!branchRows.length) {
      graph.classList.add('hidden');
      empty.classList.remove('hidden');
      empty.textContent = 'Add components to plot branch currents.';
      byId('current-graph-caption').classList.add('hidden');
      return;
    }

    const knownCurrents = branchRows
      .map((branch) => branch.current === null ? null : Math.abs(branch.current))
      .filter((current) => current !== null && Number.isFinite(current));
    const maximum = Math.max(0, ...knownCurrents);
    const scale = maximum || 1;
    const left = 38;
    const right = 272;
    const top = 12;
    const bottom = 105;
    const height = bottom - top;
    const width = right - left;

    for (let tick = 0; tick <= 4; tick++) {
      const ratio = tick / 4;
      const y = bottom - ratio * height;
      layer.append(makeSvg('line', {
        x1: left, y1: y, x2: right, y2: y,
        class: tick === 0 ? 'graph-axis' : 'graph-grid'
      }));
      if (tick === 0 || tick === 4) {
        const label = makeSvg('text', { x: left - 5, y: y + 3, class: 'graph-scale-label' });
        label.textContent = formatCurrent(maximum * ratio);
        layer.append(label);
      }
    }

    const slot = width / branchRows.length;
    const barWidth = Math.max(3, Math.min(24, slot * 0.58));
    const labelStride = Math.max(1, Math.ceil(branchRows.length / 10));
    branchRows.forEach((branch, index) => {
      const x = left + slot * (index + 0.5);
      const value = branch.current === null ? null : Math.abs(branch.current);
      const barHeight = value === null ? 3 : Math.max(value > 0 ? 2 : 1, value / scale * height);
      const bar = makeSvg('rect', {
        x: x - barWidth / 2,
        y: bottom - barHeight,
        width: barWidth,
        height: barHeight,
        rx: 2,
        class: `graph-bar${branch.current === null ? ' unknown' : branch.current < 0 ? ' negative' : ''}`
      });
      const title = makeSvg('title');
      title.textContent = `${branch.label}: ${formatSignedCurrent(branch.current)}`;
      bar.append(title);
      layer.append(bar);
      if (index % labelStride === 0 || index === branchRows.length - 1) {
        const label = makeSvg('text', { x, y: 120, class: 'graph-component-label' });
        label.textContent = branch.label;
        layer.append(label);
      }
    });

    const hasUnknown = branchRows.some((branch) => branch.current === null);
    const description = hasUnknown
      ? 'Some ideal-branch currents are undetermined.'
      : `Peak current is ${formatCurrent(maximum)}.`;
    graph.setAttribute('aria-label', `Branch current magnitudes for ${branchRows.length} components. ${description}`);
    graph.classList.remove('hidden');
    empty.classList.add('hidden');
    byId('current-graph-caption').classList.remove('hidden');
  }

  function runSimulation() {
    try {
      const result = window.CircuitSolver.simulateCircuit({
        state,
        componentById,
        terminalId,
        terminalSides,
        realComponents,
        getTerminalPosition
      });
      latestSimulation = result;
      hasValidSimulation = true;
      renderNodeLabels(result.nodeRows);
      renderComponents();
      byId('result-voltage').textContent = result.sourceVoltages.length
        ? result.sourceVoltages.map((source) => `${source.label}: ${formatNumber(source.value)} V`).join(' · ')
        : '—';
      byId('result-current').textContent = result.current === null ? 'Undetermined' : formatCurrent(result.current);
      byId('result-resistance').textContent = result.equivalentResistance === null ? '—' : `${formatNumber(result.equivalentResistance)} Ω`;
      renderAnalysisRows('node-results', result.nodeRows,
        (node) => `${node.name}:`,
        (node) => formatVoltage(node.voltage));
      result.nodeRows.forEach((node, index) => {
        byId('node-results').children[index]?.setAttribute('title', node.members.join(', '));
      });
      renderAnalysisRows('branch-results', result.branchRows,
        (branch) => `${branch.label} · ${definitions[branch.type].name}`,
        (branch) => formatSignedCurrent(branch.current));
      renderCurrentGraph(result.branchRows);
      byId('sim-result').classList.remove('hidden');
      byId('sim-indicator').className = 'sim-indicator running';
      byId('sim-message').className = 'sim-message success';
      const hasIndeterminateCurrent = result.branchRows.some((branch) => branch.current === null);
      byId('sim-message').textContent = hasIndeterminateCurrent
        ? 'Solved. Some ideal-branch currents are not uniquely determined; see the branch list.'
        : `Solved successfully. ${result.current > 0 ? 'Current is flowing through one or more branches.' : 'No current is flowing.'}`;
      renderSimulation(result);
      return true;
    } catch (error) {
      latestSimulation = null;
      hasValidSimulation = false;
      renderNodeLabels([]);
      renderComponents();
      resetCurrentGraph();
      byId('sim-result').classList.add('hidden');
      byId('sim-indicator').className = 'sim-indicator error';
      byId('sim-message').className = 'sim-message error';
      byId('sim-message').textContent = error.message;
      return false;
    }
  }

  byId('simulate-button').addEventListener('click', runSimulation);
  byId('top-run-button').addEventListener('click', () => byId('simulate-button').click());

  const downloadsReady = window.claude && typeof window.claude.use === 'function'
    ? Promise.resolve(window.claude.use('downloads')).catch(() => null)
    : Promise.resolve(null);

  byId('save-button').addEventListener('click', async () => {
    if (!hasValidSimulation) runSimulation();
    const report = window.CircuitPDF.createCircuitReport({
      state,
      definitions,
      realComponents,
      terminalSides,
      terminalId,
      getTerminalPosition,
      componentById,
      formatNumber,
      formatCurrent,
      formatVoltage,
      formatSignedCurrent,
      wireRoutes,
      computeWireCurrents: (branchRows) => window.CircuitSolver.computeWireCurrents(
        { state, getTerminalPosition, terminalSides, terminalId },
        branchRows
      ),
      statusMessage: byId('sim-message').textContent
    }, hasValidSimulation ? latestSimulation : null);

    const downloads = await downloadsReady;
    if (downloads) {
      try {
        await downloads.save({ filename: 'current-circuit-report.pdf', data: report });
        showToast('Circuit analysis saved as current-circuit-report.pdf.');
      } catch (error) {
        showToast(error && error.code === 'declined' ? 'Save cancelled.' : 'Could not save the report here.');
      }
      return;
    }
    const url = URL.createObjectURL(report);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'current-circuit-report.pdf';
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Circuit analysis saved as current-circuit-report.pdf.');
  });

  function renderFlowPath(result) {
    const box = byId('flow-direction');
    const active = result.branchRows.filter((branch) => branch.current !== null && Math.abs(branch.current) > 1e-9);
    if (!active.length) { box.classList.add('hidden'); return; }
    const edges = active.map((branch) => branch.current > 0
      ? { label: branch.label, from: branch.nodeA, to: branch.nodeB, type: branch.type }
      : { label: branch.label, from: branch.nodeB, to: branch.nodeA, type: branch.type });
    const first = edges.find((edge) => edge.type === 'battery') || edges[0];
    const names = [first.label];
    const used = new Set([first]);
    let node = first.to;
    while (node !== first.from) {
      const next = edges.find((edge) => !used.has(edge) && edge.from === node);
      if (!next) break;
      used.add(next);
      names.push(next.label);
      node = next.to;
    }
    if (node === first.from) names.push(first.label);
    byId('flow-path').textContent = names.join(' → ');
    box.classList.remove('hidden');
  }

  function renderSimulation(result) {
    componentLayer.querySelectorAll('.current-flow-dot, .lead-arrow').forEach((dot) => dot.remove());
    renderFlowPath(result);
    renderWireArrows();
    const activeWireIds = new Set(result.activeWireIds);
    wireLayer.querySelectorAll('.wire').forEach((wire) => {
      wire.classList.toggle('current-flow', activeWireIds.has(wire.dataset.wire));
    });
    for (const branch of result.branchRows) {
      const component = componentById(branch.id);
      if (!component) continue;
      const group = componentLayer.querySelector(`[data-id="${component.id}"]`);
      if (!group) continue;
      if (branch.type === 'lamp') {
        const circle = group.querySelector('circle:not(.terminal)');
        if (circle) circle.style.filter = Math.abs(branch.current || 0) > 0.001 ? 'drop-shadow(0 0 9px #efbd6c)' : '';
      }
      if (branch.current === null || Math.abs(branch.current) < 1e-12) continue;
      const symbol = group.querySelector('.component-symbol');
      if (!symbol) continue;

      const start = branch.current > 0 ? -definitions[component.type].terminals : definitions[component.type].terminals;
      const end = -start;
      const dot = makeSvg('circle', { cx: start, cy: 0, r: 3, class: 'current-flow-dot' });
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        dot.append(makeSvg('animate', {
          attributeName: 'cx',
          values: `${start};${end}`,
          dur: '1s',
          repeatCount: 'indefinite'
        }));
      }
      symbol.append(dot);
    }
  }

  byId('reset-button').addEventListener('click', () => {
    state.components = [];
    state.wires = [];
    state.selected = null;
    state.pendingTerminal = null;
    state.nextId = 1;
    camera.x = 0;
    camera.y = 0;
    camera.width = 1000;
    camera.height = 650;
    document.querySelector('.zoom-label').textContent = '100%';
    updateInspector();
    render();
    invalidateSimulation();
    byId('sim-message').className = 'sim-message';
    byId('sim-message').textContent = 'Empty circuit. Add a source and components, then connect their terminals.';
    setTool('select');
    showToast('Started a new empty circuit.');
  });

  byId('help-button').addEventListener('click', () => byId('help-modal').classList.remove('hidden'));
  byId('close-help').addEventListener('click', () => byId('help-modal').classList.add('hidden'));
  byId('help-modal').addEventListener('click', (event) => {
    if (event.target === byId('help-modal')) byId('help-modal').classList.add('hidden');
  });
  byId('properties-tab').addEventListener('click', () => {
    byId('properties-tab').classList.add('active');
    byId('results-tab').classList.remove('active');
    byId('properties-tab').setAttribute('aria-pressed', 'true');
    byId('results-tab').setAttribute('aria-pressed', 'false');
  });
  byId('results-tab').addEventListener('click', () => {
    byId('properties-tab').classList.remove('active');
    byId('results-tab').classList.add('active');
    byId('properties-tab').setAttribute('aria-pressed', 'false');
    byId('results-tab').setAttribute('aria-pressed', 'true');
    if (hasValidSimulation) {
      byId('sim-result').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      return;
    }
    byId('sim-message').textContent = 'Run the simulation to see results for the current circuit.';
    byId('simulate-button').focus();
    byId('simulate-button').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });

  byId('component-value').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') event.target.blur();
  });

  // Initial example loop
  const battery = addComponent('battery', 264, 336, 270, { label: 'V1', value: 9 });
  const circuitSwitch = addComponent('switch', 504, 168, 0, { label: 'S1', closed: true });
  const resistor = addComponent('resistor', 744, 336, 90, { label: 'R1', value: 220 });
  const lamp = addComponent('lamp', 504, 504, 180, { label: 'L1', value: 100 });
  const corners = [[264, 168], [744, 168], [744, 504], [264, 504]].map(([x, y]) => terminalId(addJunction(x, y), 'a'));
  addComponent('ground', 264, 504, 0, { label: 'GND' });
  const link = (from, to) => ({ id: `w${state.nextId++}`, from, to });
  state.wires = [
    link(terminalId(battery, 'b'), corners[0]),
    link(corners[0], terminalId(circuitSwitch, 'a')),
    link(terminalId(circuitSwitch, 'b'), corners[1]),
    link(corners[1], terminalId(resistor, 'a')),
    link(terminalId(resistor, 'b'), corners[2]),
    link(corners[2], terminalId(lamp, 'a')),
    link(terminalId(lamp, 'b'), corners[3]),
    link(corners[3], terminalId(battery, 'a'))
  ];

  state.selected = null;
  updateInspector();
  render();
})();
