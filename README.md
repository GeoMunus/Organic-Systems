# Organism Sandbox

A small HTML/JS sandbox game to build fictional organism systems by connecting organs with connectors that transport chemicals. Each organ can have abilities that transform, route, or absorb chemicals.

## Features

- Canvas editor with pan/zoom, grid snapping, selection
- Organ palette: Pump, Filter, Reactor, Sink
- Connector tool to link organs
- Chemical palette, injection tool, and custom chemical creation
- Simple simulation: packets flow along connectors; organs apply abilities
- Inspector to edit properties (positions, reactor recipe)
- Save/Load as JSON

## Run

Open `index.html` in a modern browser. No build step needed.

Shortcuts:

- V: Select tool
- O: Add organ tool
- C: Connector tool
- I: Chemical injection tool
- Space: Play/Pause
- .: Step once
- Delete: Delete selection

## Extend

To add new organ types, edit `ORGAN_TYPES` in `app.js` and provide an `ability(organ, ctx)` function. The context provides:

- `incoming(organId) -> Array<{ chemical, concentration }>`: packets delivered this tick
- `emit(fromId, { chemicalId, concentration })`: emit packet to all connected connectors
- `addPressure(organId, amount)`: increase flow speed for adjacent connectors this tick
