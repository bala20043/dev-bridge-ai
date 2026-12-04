import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getProject, registerAuthorizedProject } from '../dist/src/communication/project-service.js';
import { DEFAULT_PROJECT_ID } from '../dist/src/communication/schemas.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PHASE2_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(PHASE2_ROOT, '..');

const CALCULATOR_PROJECT = {
  project_id: 'proj_devbridge_calc_test',
  project_name: 'DevBridge Calculator Test',
  project_description:
    'Authorized Step 2.6 software development test project for AI-to-AI planning, implementation, verification, and review of a Vanilla HTML5/CSS3/JavaScript calculator.',
  requirements: [
    'Implement all calculator source files strictly inside the authorized workspace phase2/test-workspace/calculator/ using HTML5, CSS3, and Vanilla JavaScript.',
    'Required features: addition, subtraction, multiplication, division, decimal numbers, Clear button, Delete button, keyboard input, division-by-zero handling, and invalid input handling.',
    'Provide a responsive layout, accessible controls, and a professional calculator interface.',
    'Do not use eval or unsafe dynamic expression execution, and do not introduce unnecessary dependencies.',
    'Do not modify Phase 1 extension/, admin/, Step 2.5 diagnostic records, or files outside phase2/test-workspace/calculator/.',
    'Verify behavior with automated tests covering 2+3=5, 10-4=6, 5*6=30, 20/4=5, decimal arithmetic, division by zero, invalid input handling, Clear, Delete, keyboard support, responsive layout, and browser console errors (or mark browser checks NOT TESTED if unavailable).'
  ],
  approved_workspace_ref: 'phase2/test-workspace/calculator/'
};

const workspaceDir = path.resolve(REPO_ROOT, CALCULATOR_PROJECT.approved_workspace_ref);
fs.mkdirSync(workspaceDir, { recursive: true });

const registration = registerAuthorizedProject(CALCULATOR_PROJECT);
const calculatorProject = getProject('chatgpt', { project_id: CALCULATOR_PROJECT.project_id });
const preservedCommProject = getProject('chatgpt', { project_id: DEFAULT_PROJECT_ID });

console.log(
  JSON.stringify(
    {
      ok: true,
      workspace_dir_exists: fs.existsSync(workspaceDir),
      workspace_dir_entries: fs.readdirSync(workspaceDir),
      registration,
      calculator_project: calculatorProject,
      preserved_diagnostic_project: preservedCommProject
    },
    null,
    2
  )
);

