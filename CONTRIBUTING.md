# Contributing to Mindbody MCP Server

First off, thank you for considering contributing to the Mindbody MCP Server! It's people like you that make this tool better for everyone in the fitness and wellness community.

## 📋 Table of Contents

- [Code of Conduct](#code-of-conduct)
- [Getting Started](#getting-started)
- [How Can I Contribute?](#how-can-i-contribute)
- [Development Process](#development-process)
- [Style Guidelines](#style-guidelines)
- [Adding New Tools](#adding-new-tools)
- [Testing](#testing)
- [Pull Request Process](#pull-request-process)

## 📜 Code of Conduct

This project and everyone participating in it is governed by our Code of Conduct. By participating, you are expected to uphold this code. Please be respectful and constructive in all interactions.

## 🚀 Getting Started

1. Fork the repository
2. Clone your fork:
   ```bash
   git clone https://github.com/<your-username>/MindbodyMCP.git
   cd MindbodyMCP
   ```
3. Install dependencies:
   ```bash
   bun install
   ```
4. Point the four `MINDBODY_*` variables at `op://` references in your shell (or a gitignored `.env.op-refs` file) using a sandbox 1Password item — never put credential values in `.env`; see [1Password setup](README.md#1password-setup) and [Secrets and local 1Password tooling](docs/SECRETS.md). If you keep the references in `.env.op-refs`, add `--env-file .env.op-refs` to each `op run` command below.
5. Run the automated gates (no credentials needed):
   ```bash
   bun run check
   ```

## 🤝 How Can I Contribute?

### Reporting Bugs

Before creating bug reports, please check existing issues. When creating a bug report, include:

- A clear and descriptive title
- Steps to reproduce the issue
- Expected behavior
- Actual behavior
- Screenshots (if applicable)
- Your environment (OS, Bun/Node version, etc.)

### Suggesting Enhancements

Enhancement suggestions are tracked as GitHub issues. When creating an enhancement suggestion, include:

- A clear and descriptive title
- A detailed description of the proposed functionality
- Any possible drawbacks
- Mockups or examples (if applicable)

### Your First Code Contribution

Unsure where to begin? Look for issues labeled:

- `good first issue` - Simple fixes to get you started
- `help wanted` - More involved issues ideal for contributors

## 💻 Development Process

### 1. Set Up Your Development Environment

```bash
# Install Bun (if not already installed)
curl -fsSL https://bun.sh/install | bash

# Install dependencies
bun install

# Run in development mode against the sandbox (pins site -99; point the
# references at your sandbox 1Password item)
bun run dev:sandbox
```

### 2. Make Your Changes

- Create a new branch for your feature:
  ```bash
  git checkout -b feature/your-feature-name
  ```
- Make your changes following our style guidelines
- Add or update tests as needed
- Update documentation

### 3. Test Your Changes

```bash
# Run all automated gates
bun run check

# Run the test tool (add --env-file .env.op-refs if the references are in a file)
op run -- bun run test:tool

# Test with Claude Desktop
# Update your claude_desktop_config.json to point to your local version
```

### Changing Dependencies

`bun.lock` is the canonical lockfile, and `package-lock.json` keeps the Node path working. CI installs with `bun install --frozen-lockfile` and `npm ci`, so a change to `package.json` needs both lockfiles regenerated and committed:

```bash
bun install                        # updates bun.lock
npm install --package-lock-only    # updates package-lock.json
```

If a Bun job fails with `lockfile had changes, but lockfile is frozen`, run `bun install` on your branch and commit `bun.lock`. If `npm ci` reports that `package.json` and `package-lock.json` are not in sync, run the second command. Dependabot updates can change `package.json` and `package-lock.json` without `bun.lock`, so those pull requests may need the same steps.

## 📝 Style Guidelines

### TypeScript Style

- `tsconfig.json` has `strict` and `strictNullChecks` off; key result types on a literal discriminant so the compiler still rejects impossible states
- Prefer `const` over `let`
- Use async/await over callbacks
- Add types for all function parameters and returns
- Use meaningful variable names
- No comments: make intent clear with names, extracted functions, types and test titles. Facts the code cannot express go to the docs listed in `AGENTS.md` ("No comments, no decision records"), not to a comment. Do not add ADRs.

Good: typed, named for what it returns.

```typescript
async function getTeacherSchedule(
  teacherName: string,
  startDate?: string
): Promise<TeacherSchedule> {
  return buildTeacherSchedule(await findTeacher(teacherName), startDate);
}
```

Bad: untyped, and the name does not say whose schedule.

```typescript
async function getSchedule(name, date) {
  return build(await find(name), date);
}
```

### File Organization

- One import surface per domain in `src/tools/`; split by aspect past ~200 lines
- Shared types in `src/types/`
- Utility functions in `src/utils/`
- Keep files focused and under 200 lines

### Error Handling

- Always handle errors gracefully
- Provide helpful error messages
- Log errors appropriately

```typescript
try {
  const result = await apiCall();
} catch (error) {
  throw new Error(`Failed to fetch schedule: ${error.message}`);
}
```

## 🔧 Adding New Tools

### 1. Plan Your Tool

- Define clear inputs and outputs
- Consider error cases
- Think about caching strategy

### 2. Create the Tool File

Create `src/tools/yourTool.ts`, naming the export `<domain>Tool` (for example `getYourResourceTool`):

```typescript
import { YourToolResponse } from '../types/mindbody';

export async function getYourResourceTool(
  param1: string,
  param2?: number
): Promise<YourToolResponse> {
  return client.get<YourToolResponse>('/your/endpoint', { params: { Param1: param1, Param2: param2 } });
}
```

### 3. Add Types

Update `src/types/mindbody.ts`:

```typescript
export interface YourToolResponse {
  items: YourItem[];
  totalItems: number;
}
```

### 4. Register the Tool

Update `src/index.ts`:

1. Import your tool
2. Add to the `ListToolsRequest` handler (name, description, input schema)
3. Add a case in the `CallToolRequest` handler (unpack parameters)
4. Add the tool's name to `EXPECTED_TOOL_NAMES` in `tests/e2e-mcp-server.test.ts`

### 5. Document Your Tool

- Update `README.md` with tool description
- Update `docs/TOOLS.md` with parameters, guards and return shape
- No JSDoc or other comments: let names, types and tests carry intent

## 🧪 Testing

### Automated Testing

1. Add a test in `tests/your-tool.test.ts` using `bun:test`
2. Test various scenarios:
   - Normal cases
   - Edge cases
   - Error cases

### Integration Testing

Test with Claude Desktop:

1. Run your local version against the sandbox (`bun run dev:sandbox`; Bun executes TypeScript directly, so there is no build step)
2. Update Claude Desktop config
3. Test natural language queries

## 📤 Pull Request Process

1. **Update Documentation** - Ensure README.md and docs/TOOLS.md reflect your changes
2. **Add Tests** - Include tests that demonstrate your fix or feature works
3. **Follow Style** - Ensure your code follows the project style
4. **Write Clear Commit Messages** - Use the present tense ("Add feature" not "Added feature")
5. **Update Types** - Add or update TypeScript types as needed
6. **Request Review** - Tag maintainers when your PR is ready

### PR Title Format

- `feat: Add new tool for X`
- `fix: Resolve issue with Y`
- `docs: Update documentation for Z`
- `refactor: Improve performance of A`

### PR Description Template

```markdown
## Description
Brief description of changes

## Type of Change
- [ ] Bug fix
- [ ] New feature
- [ ] Documentation update
- [ ] Performance improvement

## Testing
- [ ] Tested locally
- [ ] Tested with Claude Desktop
- [ ] Added/updated tests

## Checklist
- [ ] Code follows style guidelines
- [ ] Self-reviewed code
- [ ] Updated documentation
- [ ] No console.logs left
```

## 🎉 Recognition

Contributors will be recognized in:
- Release notes
- Special thanks in documentation

Thank you for contributing to make AI-powered fitness management better for everyone! 💪
