(() => {
  'use strict';

  function findRoot(parent, item) {
    if (parent.get(item) !== item) parent.set(item, findRoot(parent, parent.get(item)));
    return parent.get(item);
  }

  function union(parent, first, second) {
    const rootA = findRoot(parent, first);
    const rootB = findRoot(parent, second);
    if (rootA !== rootB) parent.set(rootA, rootB);
  }

  function solveLinearSystem(matrix, vector) {
    const n = vector.length;
    for (let index = 0; index < n; index++) {
      const row = matrix[index];
      const scale = Math.max(...row.map(Math.abs));
      if (scale === 0) {
        if (Math.abs(vector[index]) > 1e-12) throw new Error('The circuit has conflicting ideal sources.');
        continue;
      }
      for (let column = 0; column < n; column++) row[column] /= scale;
      vector[index] /= scale;
    }
    const columnScales = Array.from({ length: n }, (_, column) => {
      const scale = Math.max(...matrix.map((row) => Math.abs(row[column])));
      return scale === 0 ? 1 : scale;
    });
    for (let row = 0; row < n; row++) {
      for (let column = 0; column < n; column++) matrix[row][column] /= columnScales[column];
    }

    const pivotColumns = [];
    let pivotRow = 0;
    for (let column = 0; column < n && pivotRow < n; column++) {
      let pivot = pivotRow;
      let pivotScore = 0;
      for (let row = pivotRow; row < n; row++) {
        const score = Math.abs(matrix[row][column]);
        if (score > pivotScore) {
          pivot = row;
          pivotScore = score;
        }
      }
      if (pivotScore < 1e-12) continue;
      [matrix[pivotRow], matrix[pivot]] = [matrix[pivot], matrix[pivotRow]];
      [vector[pivotRow], vector[pivot]] = [vector[pivot], vector[pivotRow]];
      const divisor = matrix[pivotRow][column];
      for (let j = column; j < n; j++) matrix[pivotRow][j] /= divisor;
      vector[pivotRow] /= divisor;
      for (let row = 0; row < n; row++) {
        if (row === pivotRow) continue;
        const factor = matrix[row][column];
        if (factor === 0) continue;
        for (let j = column; j < n; j++) matrix[row][j] -= factor * matrix[pivotRow][j];
        vector[row] -= factor * vector[pivotRow];
      }
      pivotColumns.push(column);
      pivotRow++;
    }

    for (let row = pivotRow; row < n; row++) {
      const rowMagnitude = Math.max(...matrix[row].map(Math.abs));
      if (rowMagnitude < 1e-12 && Math.abs(vector[row]) > 1e-10) {
        throw new Error('The circuit has conflicting ideal source voltages.');
      }
    }

    const freeColumns = new Set(Array.from({ length: n }, (_, index) => index)
      .filter((column) => !pivotColumns.includes(column)));
    const solution = Array(n).fill(0);
    const undetermined = Array(n).fill(false);
    for (let row = 0; row < pivotColumns.length; row++) {
      const column = pivotColumns[row];
      solution[column] = vector[row] / columnScales[column];
      undetermined[column] = [...freeColumns].some((freeColumn) => Math.abs(matrix[row][freeColumn]) > 1e-10);
    }
    for (const column of freeColumns) undetermined[column] = true;
    return { solution, undetermined };
  }

  function pointToSegmentDist(p, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    let t = lenSq === 0 ? 0 : ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
    const proj = { x: a.x + t * dx, y: a.y + t * dy };
    return { dist: Math.hypot(p.x - proj.x, p.y - proj.y), proj, t };
  }

  /**
   * Computes all electrical connections:
   * 1. Explicit wires
   * 2. Terminals whose endpoints touch or are brought close together (< 6px)
   * 3. Component terminals touching or sitting directly on any wire segment (< 6px)
   */
  function getConnectivityLinks(state, getTerminalPosition, terminalSides, terminalId) {
    const links = state.wires.map((wire) => [wire.from, wire.to]);
    const allTerminals = [];

    for (const component of state.components) {
      for (const side of terminalSides(component)) {
        const id = terminalId(component, side);
        const pos = getTerminalPosition(id);
        if (pos) allTerminals.push({ id, component, side, pos });
      }
    }

    // 1. Endpoint-to-endpoint proximity (< 6px tolerance)
    for (let i = 0; i < allTerminals.length; i++) {
      for (let j = i + 1; j < allTerminals.length; j++) {
        if (allTerminals[i].component.id === allTerminals[j].component.id) continue;
        const d = Math.hypot(
          allTerminals[i].pos.x - allTerminals[j].pos.x,
          allTerminals[i].pos.y - allTerminals[j].pos.y
        );
        if (d < 6) {
          links.push([allTerminals[i].id, allTerminals[j].id]);
        }
      }
    }

    // 2. Terminal-on-wire segment contact (< 6px tolerance)
    for (const term of allTerminals) {
      for (const wire of state.wires) {
        if (wire.from === term.id || wire.to === term.id) continue;
        const pA = getTerminalPosition(wire.from);
        const pB = getTerminalPosition(wire.to);
        if (!pA || !pB) continue;
        const { dist } = pointToSegmentDist(term.pos, pA, pB);
        if (dist < 6) {
          links.push([term.id, wire.from]);
        }
      }
    }

    return links;
  }

  function simulateCircuit(ctx) {
    const { state, componentById, terminalId, terminalSides, realComponents, getTerminalPosition } = ctx;
    const batteries = state.components.filter((component) => component.type === 'battery');
    const loads = state.components.filter((component) => component.type === 'resistor' || component.type === 'lamp');
    const grounds = state.components.filter((component) => component.type === 'ground');
    const linkPairs = getConnectivityLinks(state, getTerminalPosition, terminalSides, terminalId);

    const hasConnectedGround = grounds.some((ground) => {
      const gTerm = terminalId(ground, 'a');
      return linkPairs.some(([from, to]) => {
        const other = from === gTerm ? to : to === gTerm ? from : null;
        return other && componentById(other.split(':')[0])?.type !== 'ground';
      });
    });

    if (!hasConnectedGround) {
      throw new Error('Add and connect a ground component before running the simulation.');
    }

    const parent = new Map();
    for (const component of state.components) {
      for (const side of terminalSides(component)) {
        const tid = terminalId(component, side);
        parent.set(tid, tid);
      }
    }
    for (const [from, to] of linkPairs) union(parent, from, to);
    for (const ground of grounds.slice(1)) {
      union(parent, terminalId(grounds[0], 'a'), terminalId(ground, 'a'));
    }

    const nodes = [...new Set([...parent.keys()].map((item) => findRoot(parent, item)))];
    const idealBranches = [
      ...batteries.map((component) => ({ component, voltage: component.value })),
      ...state.components
        .filter((component) => component.type === 'switch' && component.closed)
        .map((component) => ({ component, voltage: 0 }))
    ];

    const islands = new Map(nodes.map((node) => [node, node]));
    for (const { component } of [...loads.map((component) => ({ component })), ...idealBranches]) {
      union(islands, findRoot(parent, terminalId(component, 'a')), findRoot(parent, terminalId(component, 'b')));
    }

    const groundNode = findRoot(parent, terminalId(grounds[0], 'a'));
    const islandRoots = new Map();
    for (const node of nodes) {
      const island = findRoot(islands, node);
      if (!islandRoots.has(island)) islandRoots.set(island, node);
      if (node === groundNode) islandRoots.set(island, groundNode);
    }

    const referenceNodes = new Set(islandRoots.values());
    const nodeIndex = new Map(nodes.filter((node) => !referenceNodes.has(node)).map((node, index) => [node, index]));
    const branchIndex = new Map(idealBranches.map(({ component }, index) => [component.id, nodeIndex.size + index]));
    const size = nodeIndex.size + idealBranches.length;
    const matrix = Array.from({ length: size }, () => Array(size).fill(0));
    const vector = Array(size).fill(0);

    const addConductance = (nodeA, nodeB, conductance) => {
      const i = nodeIndex.get(nodeA);
      const j = nodeIndex.get(nodeB);
      if (i !== undefined) matrix[i][i] += conductance;
      if (j !== undefined) matrix[j][j] += conductance;
      if (i !== undefined && j !== undefined) {
        matrix[i][j] -= conductance;
        matrix[j][i] -= conductance;
      }
    };

    for (const load of loads) {
      const nodeA = findRoot(parent, terminalId(load, 'a'));
      const nodeB = findRoot(parent, terminalId(load, 'b'));
      if (nodeA === nodeB) continue;
      addConductance(nodeA, nodeB, 1 / load.value);
    }

    for (const { component, voltage } of idealBranches) {
      const nodeA = findRoot(parent, terminalId(component, 'a'));
      const nodeB = findRoot(parent, terminalId(component, 'b'));
      const index = branchIndex.get(component.id);
      const aIndex = nodeIndex.get(nodeA);
      const bIndex = nodeIndex.get(nodeB);
      if (aIndex !== undefined) matrix[aIndex][index] += 1;
      if (bIndex !== undefined) matrix[bIndex][index] -= 1;
      if (aIndex !== undefined) matrix[index][aIndex] -= 1;
      if (bIndex !== undefined) matrix[index][bIndex] += 1;
      vector[index] = voltage;
    }

    const solved = size ? solveLinearSystem(matrix, vector) : { solution: [], undetermined: [] };
    const { solution, undetermined } = solved;

    const voltageAt = (node) => {
      if (referenceNodes.has(node)) return 0;
      const index = nodeIndex.get(node);
      return undetermined[index] ? null : solution[index];
    };

    const referenceIndex = new Map([...referenceNodes].map((node, index) => [node, index + 1]));
    const nodeNames = new Map(nodes.map((node) => [
      node,
      referenceNodes.has(node)
        ? `GND${referenceIndex.get(node)}`
        : `N${nodeIndex.get(node) + 1}`
    ]));

    const nodeMembers = new Map(nodes.map((node) => [node, []]));
    const nodeTerminals = new Map(nodes.map((node) => [node, []]));
    for (const terminal of parent.keys()) {
      const [componentId, side] = terminal.split(':');
      const comp = componentById(componentId);
      const node = findRoot(parent, terminal);
      if (comp && comp.type !== 'junction') {
        nodeMembers.get(node).push(`${comp.label}.${side}`);
      }
      nodeTerminals.get(node).push(terminal);
    }

    // Filter out isolated unused junctions from node labels, while keeping every true electrical node
    const nodeRows = nodes
      .filter((node) => {
        const terms = nodeTerminals.get(node);
        const hasRealComp = terms.some((t) => componentById(t.split(':')[0])?.type !== 'junction');
        const wireDegree = state.wires.filter((w) => terms.includes(w.from) || terms.includes(w.to)).length;
        return hasRealComp || wireDegree >= 2;
      })
      .map((node) => ({
        root: node,
        name: nodeNames.get(node),
        members: nodeMembers.get(node).length ? nodeMembers.get(node) : ['Wire junction'],
        terminals: nodeTerminals.get(node),
        voltage: voltageAt(node)
      }));

    const branchRows = realComponents().filter((component) => component.type !== 'ground').map((component) => {
      const nodeA = findRoot(parent, terminalId(component, 'a'));
      const nodeB = findRoot(parent, terminalId(component, 'b'));
      let current = 0;
      let voltage = null;
      if (component.type === 'battery' || (component.type === 'switch' && component.closed)) {
        const index = branchIndex.get(component.id);
        current = undetermined[index] ? null : solution[index];
        const voltageA = voltageAt(nodeA);
        const voltageB = voltageAt(nodeB);
        voltage = voltageA === null || voltageB === null ? null : voltageA - voltageB;
      } else if (component.type === 'resistor' || component.type === 'lamp') {
        const voltageA = voltageAt(nodeA);
        const voltageB = voltageAt(nodeB);
        voltage = voltageA === null || voltageB === null ? null : voltageA - voltageB;
        current = voltage === null ? null : voltage / component.value;
      } else if (component.type === 'switch' && !component.closed
          && findRoot(islands, nodeA) === findRoot(islands, nodeB)) {
        const voltageA = voltageAt(nodeA);
        const voltageB = voltageAt(nodeB);
        voltage = voltageA === null || voltageB === null ? null : voltageA - voltageB;
      }
      return { id: component.id, label: component.label, type: component.type, current, voltage, nodeA, nodeB };
    });

    const scaleI = Math.max(1e-12, ...branchRows.map((b) => b.current === null ? 0 : Math.abs(b.current)));
    for (const branch of branchRows) {
      if (branch.current !== null && Math.abs(branch.current) < scaleI * 1e-10) branch.current = 0;
      if (branch.voltage !== null && Math.abs(branch.voltage) < 1e-9) branch.voltage = 0;
    }
    for (const row of nodeRows) if (row.voltage !== null && Math.abs(row.voltage) < 1e-9) row.voltage = 0;

    const sourceCurrent = batteries.length === 1
      ? branchRows.find((branch) => branch.type === 'battery').current
      : null;
    const equivalentResistance = sourceCurrent !== null && Math.abs(sourceCurrent) > 0
      ? Math.abs(batteries[0].value / sourceCurrent)
      : null;
    const hasIndeterminateCurrent = branchRows.some((branch) => branch.current === null);
    const current = hasIndeterminateCurrent
      ? null
      : Math.max(0, ...branchRows.map((branch) => Math.abs(branch.current)));

    const activeNodes = new Set();
    for (const branch of branchRows) {
      if (branch.current === null || Math.abs(branch.current) < 1e-12) continue;
      const component = componentById(branch.id);
      activeNodes.add(findRoot(parent, terminalId(component, 'a')));
      activeNodes.add(findRoot(parent, terminalId(component, 'b')));
    }

    const activeWireIds = state.wires
      .filter((wire) => activeNodes.has(findRoot(parent, wire.from)))
      .map((wire) => wire.id);
    const sourceVoltages = batteries.map(({ label, value }) => ({ label, value }));

    return { current, sourceVoltages, equivalentResistance, nodeRows, branchRows, activeWireIds, linkPairs };
  }

  function computeWireCurrents(ctx, branchRows) {
    const { state, getTerminalPosition, terminalSides, terminalId } = ctx;
    if (branchRows.some((branch) => branch.current === null)) return null;
    const injection = new Map();
    const add = (id, amount) => injection.set(id, (injection.get(id) || 0) + amount);
    for (const branch of branchRows) {
      add(`${branch.id}:a`, -branch.current);
      add(`${branch.id}:b`, branch.current);
    }

    const links = getConnectivityLinks(state, getTerminalPosition, terminalSides, terminalId);
    const wireMap = new Map();
    for (const wire of state.wires) {
      wireMap.set(`${wire.from}|${wire.to}`, wire);
      wireMap.set(`${wire.to}|${wire.from}`, wire);
    }

    const edges = links.map(([from, to]) => ({
      wire: wireMap.get(`${from}|${to}`) || null,
      from,
      to
    }));

    const adjacency = new Map();
    for (const edge of edges) {
      for (const id of [edge.from, edge.to]) if (!adjacency.has(id)) adjacency.set(id, []);
      adjacency.get(edge.from).push(edge);
      adjacency.get(edge.to).push(edge);
    }

    const currents = new Map();
    const visited = new Set();
    for (const root of adjacency.keys()) {
      if (visited.has(root)) continue;
      const order = [];
      const treeEdge = new Map();
      const stack = [root];
      visited.add(root);
      while (stack.length) {
        const id = stack.pop();
        order.push(id);
        for (const edge of adjacency.get(id)) {
          const other = edge.from === id ? edge.to : edge.from;
          if (visited.has(other)) continue;
          visited.add(other);
          treeEdge.set(other, { edge, parent: id });
          stack.push(other);
        }
      }
      const subtotal = new Map(order.map((id) => [id, injection.get(id) || 0]));
      for (const id of order.reverse()) {
        const link = treeEdge.get(id);
        if (!link) continue;
        const carried = subtotal.get(id);
        subtotal.set(link.parent, subtotal.get(link.parent) + carried);
        if (link.edge.wire) currents.set(link.edge.wire.id, link.edge.from === id ? carried : -carried);
      }
    }
    return currents;
  }

  window.CircuitSolver = {
    simulateCircuit,
    computeWireCurrents,
    getConnectivityLinks,
    pointToSegmentDist
  };
})();
