# Canvas de Negócio IA

Gere o Business Model Canvas (Canvas de Modelo de Negócio) completo do seu negócio com IA e exporte como imagem. Ferramenta BYOK para a Comunidade Maestros da IA.

## Stack
- Static site (Netlify) — no build, no server-side secrets
- BYOK: OpenRouter / OpenAI / Google Gemini (user's own key, localStorage only)
- Membership gate via the unified hosted gate (`gate.maestrosdaia.com/v1/membership-gate.js`) → n8n `verify-membership`
- Design direction: **Atelier Whiteboard** (strategy-workshop dry-erase whiteboard + sticky notes)

## What it does
Turns a short business brief into the canonical 9-block Osterwalder Business Model Canvas,
rendered as an editable workshop wall (color-coded sticky notes). Per-block regeneration,
inline edit, model variants, retina PNG + text export, and a localStorage library of canvases.

## Live
https://canvasia.maestrosdaia.com
