import { createRequire as __createRequire } from "node:module";
import { fileURLToPath as __fileURLToPath } from "node:url";
import { dirname as __dirname_of } from "node:path";
const require = __createRequire(import.meta.url);
const __filename = __fileURLToPath(import.meta.url);
const __dirname = __dirname_of(__filename);

// src/catalog.ts
import { copyFileSync, existsSync as existsSync3, readFileSync as readFileSync3 } from "node:fs";

// src/atomic-write.ts
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
function atomicWriteFileSync(file, content, mode = 384) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(temp, content, { mode });
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
    }
    throw error;
  }
}

// src/shell.ts
function shellWords(input) {
  const words = [];
  let word = "";
  let quoteChar = null;
  let escaped = false;
  for (const ch of input.trim()) {
    if (escaped) {
      word += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quoteChar !== "'") {
      escaped = true;
      continue;
    }
    if (quoteChar) {
      if (ch === quoteChar) quoteChar = null;
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quoteChar = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (word) {
        words.push(word);
        word = "";
      }
    } else word += ch;
  }
  if (escaped || quoteChar) throw new Error("Incomplete quoting or escaping in SSH command");
  if (word) words.push(word);
  return words;
}
function quote(value) {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

// src/ssh/config.ts
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

// node_modules/ssh-config/lib/glob.js
function escapeChars(text2, chars) {
  for (let char of chars) {
    text2 = text2.replace(new RegExp("\\" + char, "g"), "\\" + char);
  }
  return text2;
}
function match(pattern, text2) {
  pattern = escapeChars(pattern, "\\()[]{}.+^$|");
  pattern = pattern.replace(/\*/g, ".*").replace(/\?/g, ".?");
  return new RegExp("^(?:" + pattern + ")$").test(text2);
}
function glob(patternList, text2) {
  const patterns = Array.isArray(patternList) ? patternList : patternList.split(/,/);
  let result = false;
  for (const pattern of patterns) {
    const negate = pattern[0] == "!";
    if (negate && match(pattern.slice(1), text2)) {
      return false;
    } else if (match(pattern, text2)) {
      result = true;
    }
  }
  return result;
}
var glob_default = glob;

// node_modules/ssh-config/lib/ssh-config.js
import { spawnSync } from "node:child_process";
import os from "node:os";
var RE_SPACE = /\s/;
var RE_LINE_BREAK = /\r|\n/;
var RE_SECTION_DIRECTIVE = /^(Host|Match)$/i;
var RE_MULTI_VALUE_DIRECTIVE = /^(GlobalKnownHostsFile|Host|IPQoS|SendEnv|UserKnownHostsFile|ProxyCommand|KnownHostsCommand|Match|CanonicalDomains|Include)$/i;
var RE_COMMAND_DIRECTIVE = /^(ProxyCommand|KnownHostsCommand)$/i;
var RE_QUOTE_DIRECTIVE = /^(?:CertificateFile|IdentityFile|IdentityAgent|User|Include)$/i;
var RE_SINGLE_LINE_DIRECTIVE = /^(Include|IdentityFile)$/i;
var LineType;
(function(LineType2) {
  LineType2[LineType2["DIRECTIVE"] = 1] = "DIRECTIVE";
  LineType2[LineType2["COMMENT"] = 2] = "COMMENT";
  LineType2[LineType2["EMPTY"] = 3] = "EMPTY";
})(LineType || (LineType = {}));
var REPEATABLE_DIRECTIVES = [
  "IdentityFile",
  "LocalForward",
  "RemoteForward",
  "DynamicForward",
  "CertificateFile"
];
function compare(line, opts) {
  return opts.hasOwnProperty(line.param) && opts[line.param] === line.value;
}
function getIndent(config) {
  for (const line of config) {
    if (line.type === LineType.DIRECTIVE && "config" in line) {
      for (const subline of line.config) {
        if (subline.before) {
          return subline.before;
        }
      }
    }
  }
  return "  ";
}
function match2(criteria, context) {
  const testCriterion = (key, criterion) => {
    switch (key.toLowerCase()) {
      case "all":
        return true;
      case "final":
        if (context.inFinalPass) {
          return true;
        }
        context.doFinalPass = true;
        return false;
      case "exec":
        if (!context.options.matchExec) {
          return false;
        }
        const command = `function main {
          ${criterion}
        }
        main`;
        return spawnSync(command, { shell: true }).status === 0;
      case "host":
        return glob_default(criterion, context.params.HostName);
      case "originalhost":
        return glob_default(criterion, context.params.OriginalHost);
      case "user":
        return glob_default(criterion, context.params.User);
      case "localuser":
        return glob_default(criterion, context.params.LocalUser);
    }
  };
  for (const key in criteria) {
    const criterion = criteria[key];
    const values = Array.isArray(criterion) ? criterion.map(({ val }) => val) : criterion;
    if (!testCriterion(key, values)) {
      return false;
    }
  }
  return true;
}
var SSHConfig = class _SSHConfig extends Array {
  /** shortcut to access {@link LineType.DIRECTIVE} */
  static DIRECTIVE = LineType.DIRECTIVE;
  /** shortcut to access {@link LineType.COMMENT} */
  static COMMENT = LineType.COMMENT;
  /** shortcut to access {@link LineType.EMPTY} */
  static EMPTY = LineType.EMPTY;
  /**
   * Parse SSH config text into structured object.
   */
  static parse(text2) {
    return parse(text2);
  }
  /**
   * Stringify structured object into SSH config text.
   */
  static stringify(config) {
    return stringify(config);
  }
  compute(opts, computeOpts) {
    if (typeof opts === "string")
      opts = { Host: opts };
    let userInfo;
    try {
      userInfo = os.userInfo();
    } catch {
      userInfo = { username: process.env.USER || process.env.USERNAME || "" };
    }
    const context = {
      params: {
        Host: opts.Host,
        HostName: opts.Host,
        OriginalHost: opts.Host,
        User: userInfo.username,
        LocalUser: userInfo.username
      },
      options: {
        ignoreCase: computeOpts?.ignoreCase === true,
        matchExec: computeOpts?.matchExec !== false
      },
      inFinalPass: false,
      doFinalPass: false
    };
    const obj = {};
    const setProperty = (name, value) => {
      const key = computeOpts?.ignoreCase ? name.toLowerCase() : name;
      let val;
      if (Array.isArray(value)) {
        if (RE_COMMAND_DIRECTIVE.test(key)) {
          val = value.map(({ val: val2, separator, quoted }) => {
            return `${separator}${quoted ? `"${val2.replace(/"/g, '\\"')}"` : val2}`;
          }).join("").trim();
        } else {
          val = value.map(({ val: val2 }) => val2);
        }
      } else {
        val = value;
      }
      const val0 = Array.isArray(val) ? val[0] : val;
      const isRepeatable = REPEATABLE_DIRECTIVES.some((d) => d.toLowerCase() === name.toLowerCase());
      if (isRepeatable) {
        const list2 = obj[key] || (obj[key] = []);
        list2.push(...[].concat(val));
      } else if (obj[key] == null) {
        if (name === "HostName") {
          context.params.HostName = val0;
        } else if (name === "User") {
          context.params.User = val0;
        }
        obj[key] = val;
      }
    };
    if (opts.User !== void 0) {
      setProperty("User", opts.User);
    }
    const doPass = () => {
      for (const line of this) {
        if (line.type !== LineType.DIRECTIVE)
          continue;
        if (/^host$/i.test(line.param) && glob_default(Array.isArray(line.value) ? line.value.map(({ val }) => val) : line.value, context.params.Host)) {
          let canonicalizeHostName = false;
          let canonicalDomains = [];
          setProperty(line.param, line.value);
          for (const subline of line.config) {
            if (subline.type === LineType.DIRECTIVE) {
              setProperty(subline.param, subline.value);
              if (/^CanonicalizeHostName$/i.test(subline.param) && subline.value === "yes") {
                canonicalizeHostName = true;
              }
              if (/^CanonicalDomains$/i.test(subline.param) && Array.isArray(subline.value)) {
                canonicalDomains = subline.value.map(({ val }) => val);
              }
            }
          }
          if (canonicalDomains.length > 0 && canonicalizeHostName && context.params.Host === context.params.OriginalHost) {
            for (const domain of canonicalDomains) {
              const host = `${context.params.OriginalHost}.${domain}`;
              const { status: status2, stderr } = spawnSync("nslookup", [host]);
              if (status2 === 0 && !/can't find/.test(stderr.toString())) {
                context.params.Host = host;
                setProperty("Host", host);
                doPass();
                break;
              }
            }
          }
        } else if (/^match$/i.test(line.param) && "criteria" in line && match2(line.criteria, context)) {
          for (const subline of line.config) {
            if (subline.type === LineType.DIRECTIVE) {
              setProperty(subline.param, subline.value);
            }
          }
        } else if (!/^(host|match)$/i.test(line.param)) {
          setProperty(line.param, line.value);
        }
      }
    };
    doPass();
    if (context.doFinalPass) {
      context.inFinalPass = true;
      context.params.Host = context.params.HostName;
      doPass();
    }
    return obj;
  }
  find(opts) {
    if (typeof opts === "function")
      return super.find(opts);
    if (!(opts && ("Host" in opts || "Match" in opts))) {
      throw new Error("Can only find by Host or Match");
    }
    return super.find((line) => "param" in line && compare(line, opts));
  }
  remove(opts) {
    let index;
    if (typeof opts === "function") {
      index = super.findIndex(opts);
    } else if (!(opts && ("Host" in opts || "Match" in opts))) {
      throw new Error("Can only remove by Host or Match");
    } else {
      index = super.findIndex((line) => "param" in line && compare(line, opts));
    }
    if (index >= 0)
      return this.splice(index, 1);
  }
  /**
   * Convert this SSH config to its textual presentation via {@link stringify}.
   */
  toString() {
    return stringify(this);
  }
  /**
   * Append new section to existing SSH config.
   */
  append(opts) {
    const indent = getIndent(this);
    const lastEntry = this.length > 0 ? this[this.length - 1] : null;
    let config = lastEntry && lastEntry.config || this;
    let configWas = this;
    let lastLine = config.length > 0 ? config[config.length - 1] : lastEntry;
    if (lastLine && !lastLine.after)
      lastLine.after = "\n";
    let sectionLineFound = config !== configWas;
    for (const param in opts) {
      const value = opts[param];
      const line = {
        type: LineType.DIRECTIVE,
        param,
        separator: " ",
        value: Array.isArray(value) ? value.map((val, i) => ({ val, separator: i === 0 ? "" : " " })) : value,
        before: sectionLineFound ? indent : indent.replace(/  |\t/, ""),
        after: "\n"
      };
      if (RE_SECTION_DIRECTIVE.test(param)) {
        sectionLineFound = true;
        line.before = indent.replace(/  |\t/, "");
        config = configWas;
        if (lastLine && lastLine.after === "\n")
          lastLine.after += "\n";
        config.push(line);
        config = line.config = new _SSHConfig();
      } else {
        config.push(line);
      }
      lastLine = line;
    }
    return configWas;
  }
  /**
   * Prepend new section to existing SSH config.
   */
  prepend(opts, beforeFirstSection = false) {
    const indent = getIndent(this);
    let config = this;
    let i = 0;
    if (beforeFirstSection) {
      while (i < this.length && !("config" in this[i])) {
        i += 1;
      }
      if (i >= this.length) {
        return this.append(opts);
      }
    }
    let sectionLineFound = false;
    let processedLines = 0;
    for (const param in opts) {
      processedLines += 1;
      const value = opts[param];
      const line = {
        type: LineType.DIRECTIVE,
        param,
        separator: " ",
        value: Array.isArray(value) ? value.map((val, i2) => ({ val, separator: i2 === 0 ? "" : " " })) : value,
        before: "",
        after: "\n"
      };
      if (RE_SECTION_DIRECTIVE.test(param)) {
        line.before = indent.replace(/  |\t/, "");
        config.splice(i, 0, line);
        config = line.config = new _SSHConfig();
        sectionLineFound = true;
        continue;
      }
      if (processedLines === Object.keys(opts).length) {
        line.after += "\n";
      }
      if (!sectionLineFound) {
        config.splice(i, 0, line);
        i += 1;
        if (RE_SINGLE_LINE_DIRECTIVE.test(param)) {
          line.after += "\n";
        }
        continue;
      }
      line.before = indent;
      config.push(line);
    }
    return config;
  }
};
function parse(text2) {
  const input = typeof text2 === "string" ? text2 : text2.toString("utf-8");
  let i = 0;
  let chr = next();
  let config = new SSHConfig();
  let configWas = config;
  function next() {
    return input[i++];
  }
  function space() {
    let spaces = "";
    while (RE_SPACE.test(chr)) {
      spaces += chr;
      chr = next();
    }
    return spaces;
  }
  function linebreak() {
    let breaks = "";
    while (RE_LINE_BREAK.test(chr)) {
      breaks += chr;
      chr = next();
    }
    return breaks;
  }
  function parameter() {
    let param = "";
    while (chr && /[^ \t=]/.test(chr)) {
      param += chr;
      chr = next();
    }
    return param;
  }
  function separator() {
    let sep = space();
    if (chr === "=") {
      sep += chr;
      chr = next();
    }
    return sep + space();
  }
  function value() {
    let val = "";
    let quoted = false;
    let escaped = false;
    while (chr && !RE_LINE_BREAK.test(chr)) {
      if (escaped) {
        val += chr === '"' ? chr : `\\${chr}`;
        escaped = false;
      } else if (chr === '"' && (!val || quoted)) {
        quoted = !quoted;
      } else if (chr === "\\") {
        escaped = true;
      } else if (chr === "#" && !quoted) {
        break;
      } else {
        val += chr;
      }
      chr = next();
    }
    if (quoted || escaped) {
      throw new Error(`Unexpected line break at ${val}`);
    }
    return val.trim();
  }
  function comment() {
    const type = LineType.COMMENT;
    let content = "";
    while (chr && !RE_LINE_BREAK.test(chr)) {
      content += chr;
      chr = next();
    }
    return { type, content, before: "", after: "" };
  }
  function values() {
    const results = [];
    let val = "";
    let valQuoted = false;
    let valSeparator = " ";
    let quoted = false;
    let escaped = false;
    while (chr && !RE_LINE_BREAK.test(chr)) {
      if (escaped) {
        val += chr === '"' ? chr : `\\${chr}`;
        escaped = false;
      } else if (chr === '"') {
        quoted = !quoted;
      } else if (chr === "\\") {
        escaped = true;
      } else if (quoted) {
        val += chr;
        valQuoted = true;
      } else if (/[ \t=]/.test(chr)) {
        if (val) {
          results.push({ val, separator: valSeparator, quoted: valQuoted });
          val = "";
          valQuoted = false;
          valSeparator = chr;
        }
      } else if (chr === "#" && results.length > 0) {
        break;
      } else {
        val += chr;
      }
      chr = next();
    }
    if (quoted || escaped) {
      throw new Error(`Unexpected line break at ${results.map(({ val: val2 }) => val2).concat(val).join(" ")}`);
    }
    if (val)
      results.push({ val, separator: valSeparator, quoted: valQuoted });
    return results.length > 1 ? results : results[0].val;
  }
  function directive() {
    const type = LineType.DIRECTIVE;
    const param = parameter();
    const multiple = RE_MULTI_VALUE_DIRECTIVE.test(param);
    const result = {
      type,
      param,
      separator: separator(),
      quoted: !multiple && chr === '"',
      value: multiple ? values() : value(),
      before: "",
      after: ""
    };
    if (!result.quoted)
      delete result.quoted;
    if (/^Match$/i.test(param)) {
      const criteria = {};
      if (typeof result.value === "string") {
        result.value = [{ val: result.value, separator: "", quoted: result.quoted }];
      }
      let i2 = 0;
      while (i2 < result.value.length) {
        const { val: keyword } = result.value[i2];
        switch (keyword.toLowerCase()) {
          case "all":
          case "canonical":
          case "final":
            criteria[keyword] = [];
            i2 += 1;
            break;
          default:
            if (i2 + 1 >= result.value.length) {
              throw new Error(`Missing value for match criteria ${keyword}`);
            }
            criteria[keyword] = result.value[i2 + 1].val;
            i2 += 2;
            break;
        }
      }
      result.criteria = criteria;
    }
    return result;
  }
  function line() {
    const before = space();
    const node = chr === "#" ? comment() : directive();
    const after = linebreak();
    node.before = before;
    node.after = after;
    return node;
  }
  while (chr) {
    let node = line();
    if (node.type === LineType.DIRECTIVE && RE_SECTION_DIRECTIVE.test(node.param)) {
      config = configWas;
      config.push(node);
      config = node.config = new SSHConfig();
    } else if (node.type === LineType.DIRECTIVE && !node.param) {
      if (config.length === 0) {
        if (configWas.length === 0) {
          configWas.push({ type: LineType.EMPTY, before: "", after: node.before });
        } else {
          configWas[configWas.length - 1].after += node.before;
        }
      } else {
        config[config.length - 1].after += node.before;
      }
    } else {
      config.push(node);
    }
  }
  return configWas;
}
function stringify(config) {
  let str = "";
  function formatValue(value, quoted) {
    if (Array.isArray(value)) {
      let result = "";
      for (const { val, separator, quoted: quoted2 } of value) {
        result += (result ? separator : "") + formatValue(val, quoted2 || RE_SPACE.test(val));
      }
      return result;
    }
    return quoted ? `"${value}"` : value;
  }
  function formatDirective(line) {
    const quoted = line.quoted || RE_QUOTE_DIRECTIVE.test(line.param) && typeof line.value === "string" && RE_SPACE.test(line.value);
    const value = formatValue(line.value, quoted);
    return `${line.param}${line.separator}${value}`;
  }
  const format = (line) => {
    str += line.before;
    if (line.type === LineType.COMMENT) {
      str += line.content;
    } else if (line.type === LineType.DIRECTIVE && REPEATABLE_DIRECTIVES.includes(line.param)) {
      (Array.isArray(line.value) ? line.value : [line.value]).forEach((value, i, values) => {
        str += formatDirective({ ...line, value: typeof value !== "string" ? value.val : value });
        if (i < values.length - 1)
          str += `
${line.before}`;
      });
    } else if (line.type === LineType.DIRECTIVE) {
      str += formatDirective(line);
    }
    str += line.after;
    if ("config" in line) {
      line.config.forEach(format);
    }
  };
  config.forEach(format);
  return str;
}

// src/ssh/config.ts
function isHomeRelativePath(filePath) {
  return filePath === "~" || filePath.startsWith("~/");
}
function loadSshConfig() {
  const path = join(homedir(), ".ssh", "config");
  if (!existsSync(path)) return new SSHConfig();
  return SSHConfig.parse(readFileSync(path, "utf8"));
}
function sshHostOptions(config, alias) {
  const applicable = new SSHConfig();
  for (const line of config) {
    if (line.type !== SSHConfig.DIRECTIVE) continue;
    if (/^Match$/i.test(line.param)) throw new Error("SSH config Match sections are not supported");
    if (/^Host$/i.test(line.param) && "config" in line) {
      const patterns = typeof line.value === "string" ? line.value : line.value.map((part) => part.val);
      if (glob_default(patterns, alias)) applicable.push(...line.config);
    } else {
      applicable.push(line);
    }
  }
  const options = applicable.compute(alias, { ignoreCase: true, matchExec: false });
  if (options.include !== void 0) throw new Error(`SSH config include is not supported for ${alias}`);
  for (const option of ["proxycommand", "canonicalizehostname"]) {
    const value = options[option];
    if (value !== void 0 && value !== "none" && value !== "no") {
      throw new Error(`SSH config ${option} is not supported for ${alias}`);
    }
  }
  return options;
}
function expandSshPath(path, tokens) {
  const expanded = path.replace(/%./g, (token) => {
    const value = tokens[token[1]];
    if (value === void 0) throw new Error(`Unsupported SSH config token ${token}`);
    return value;
  });
  if (isHomeRelativePath(expanded)) return join(homedir(), expanded.slice(2));
  if (expanded.startsWith("~")) throw new Error(`Unsupported SSH home path: ${expanded}`);
  return resolve(homedir(), expanded);
}
function resolveSshHost(config, alias, command, overrides = {}, ancestors = []) {
  const options = sshHostOptions(config, alias);
  const localUser = process.env.USER || process.env.USERNAME || "root";
  const username = overrides.username ?? String(options.user ?? localUser);
  const host = String(options.hostname ?? alias).replace(/%h/g, alias);
  const port = overrides.port ?? Number(options.port ?? 22);
  if (!host || !username || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid SSH host, username or port");
  const routeId = `${username}@${alias}:${port}`;
  if (ancestors.includes(routeId)) throw new Error(`Cyclic SSH ProxyJump: ${[...ancestors, routeId].join(" \u2192 ")}`);
  const tokens = { "%": "%", d: homedir(), h: host, n: alias, p: String(port), r: username, u: localUser };
  const configuredKeys = options.identityfile;
  const identityFiles = [...new Set((overrides.identityFile ? [overrides.identityFile] : configuredKeys ?? [
    "~/.ssh/id_ed25519",
    "~/.ssh/id_ecdsa",
    "~/.ssh/id_rsa"
  ]).filter((path) => path !== "none").map((path) => expandSshPath(path, tokens)))];
  const identityAgent = options.identityagent;
  const agent = identityAgent === "none" ? void 0 : identityAgent && identityAgent !== "SSH_AUTH_SOCK" ? expandSshPath(String(identityAgent), tokens) : process.env.SSH_AUTH_SOCK;
  const proxyJump = overrides.proxyJump ?? options.proxyjump;
  const jumps = proxyJump && proxyJump !== "none" ? String(proxyJump).split(",").flatMap((value) => {
    const match3 = value.trim().match(/^(?:([^@\s,]+)@)?(\[[^\]\s]+\]|[^:@\s,]+)(?::(\d+))?$/);
    if (!match3) throw new Error(`Invalid SSH jump host: ${value}; expected [USER@]HOST[:PORT]`);
    const hop = resolveSshHost(config, match3[2].replace(/^\[|\]$/g, ""), `ssh ${quote(value)}`, {
      username: match3[1],
      port: match3[3] === void 0 ? void 0 : Number(match3[3])
    }, [...ancestors, routeId]);
    const { jumps: preceding, ...destination } = hop;
    return [...preceding ?? [], destination];
  }) : [];
  return {
    host,
    port,
    username,
    command,
    label: `${username}@${host}:${port}`,
    ...overrides.identityFile ? { identityFile: identityFiles[0] } : {},
    identityFiles,
    ...agent ? { agent } : {},
    ...agent && (overrides.identityFile || options.identitiesonly === "yes") ? { agentIdentities: identityFiles } : {},
    ...jumps.length ? { jumps } : {}
  };
}
function parseSshCommand(command) {
  const args = shellWords(command);
  if (args[0] !== "ssh") throw new Error("Command must start with ssh, for example: ssh root@host -p 22");
  let port;
  let username;
  let identityFile;
  let target;
  let proxyJump;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-p") {
      port = Number(args[++i]);
      continue;
    }
    if (arg.startsWith("-p") && arg.length > 2) {
      port = Number(arg.slice(2));
      continue;
    }
    if (arg === "-l") {
      username = args[++i];
      if (!username || username.startsWith("-")) throw new Error("SSH option -l requires a username");
      continue;
    }
    if (arg === "-i") {
      if (identityFile !== void 0) throw new Error("Only one SSH identity file may be specified");
      identityFile = args[++i];
      if (!identityFile) throw new Error("SSH option -i requires a private key path");
      continue;
    }
    if (arg.startsWith("-i") && arg.length > 2) {
      if (identityFile !== void 0) throw new Error("Only one SSH identity file may be specified");
      identityFile = arg.slice(2);
      continue;
    }
    if (arg.startsWith("-J") || arg.startsWith("-o")) {
      let value = arg.length === 2 ? args[++i] : arg.slice(2);
      if (arg.startsWith("-o")) {
        const option = value?.match(/^ProxyJump(?:=|\s+)(.+)$/i);
        if (!option) throw new Error("Only -o ProxyJump=... is supported");
        value = option[1];
      }
      if (!value || value.startsWith("-")) throw new Error("SSH option -J requires a jump host");
      if (proxyJump !== void 0) throw new Error("Specify one ProxyJump list; separate multiple jump hosts with commas");
      proxyJump = value;
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`Unsupported SSH option ${arg}; only -p, -l, -i, -J, and -o ProxyJump=... are supported`);
    if (!target) target = arg;
    else throw new Error("Unexpected extra argument in SSH command");
  }
  if (!target) throw new Error("Invalid SSH host or port");
  if (identityFile && !isHomeRelativePath(identityFile) && !isAbsolute(identityFile)) {
    throw new Error("SSH identity file must use an absolute path or ~/...");
  }
  const at = target.lastIndexOf("@");
  const host = (at >= 0 ? target.slice(at + 1) : target).replace(/^\[|\]$/g, "");
  if (at >= 0) username = target.slice(0, at);
  if (!host || username === "") throw new Error("Invalid SSH username or host");
  return resolveSshHost(loadSshConfig(), host, command, { port, username, identityFile, proxyJump });
}
function cacheId(config) {
  return `${config.username}@${config.host}:${config.port}`;
}

// src/memory.ts
import { existsSync as existsSync2, readFileSync as readFileSync2 } from "node:fs";
import { join as join2 } from "node:path";
var SAFE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
function projectMemoryPath(memoryDir2, name) {
  if (!SAFE_NAME.test(name)) throw new Error(`Invalid project name: ${name}`);
  return join2(memoryDir2, "projects", `${name}.json`);
}
var hostMemoryPath = (memoryDir2, serverId) => join2(memoryDir2, `${Buffer.from(serverId, "utf8").toString("base64url")}.json`);
function serverIdsForSsh(ssh) {
  try {
    const parsed = parseSshCommand(ssh);
    return [`${parsed.username}@${parsed.host}`];
  } catch {
    return [];
  }
}
function writeMemoryFile(path, memory2) {
  atomicWriteFileSync(path, JSON.stringify(memory2, null, 2) + "\n");
}
function parseEntries(value) {
  if (!Array.isArray(value)) throw new Error("expected an object with an entries array");
  const ids = /* @__PURE__ */ new Set();
  return value.map((entry, index) => {
    if (!entry || typeof entry.id !== "string" || !entry.id.trim() || typeof entry.content !== "string" || !entry.content.trim()) {
      throw new Error(`entry ${index + 1} must contain non-empty string id and content fields`);
    }
    const id = entry.id.trim();
    if (ids.has(id)) throw new Error(`duplicate entry id: ${id}`);
    ids.add(id);
    return { id, content: entry.content.trim() };
  });
}
var legacyEntries = (text2) => text2.trim().split(/\n\s*\n/).map((content) => content.trim()).filter(Boolean).map((content, index) => ({ id: `legacy-${String(index + 1).padStart(3, "0")}`, content }));
function migrateMemories(memoryDir2, sources) {
  const warnings = [];
  for (const source of sources) {
    try {
      const target = projectMemoryPath(memoryDir2, source.name);
      if (existsSync2(target)) continue;
      const old = source.serverIds.map((id) => hostMemoryPath(memoryDir2, id)).find((path) => existsSync2(path));
      let entries;
      if (old) {
        try {
          entries = parseEntries(JSON.parse(readFileSync2(old, "utf8")).entries);
        } catch (error) {
          warnings.push(`Memory file ${old} was not migrated to project ${source.name}: ${error.message}`);
        }
      }
      if (!entries && source.legacy) entries = legacyEntries(source.legacy);
      if (entries) writeMemoryFile(target, { project: source.name, entries });
    } catch (error) {
      warnings.push(`Memory migration for project ${source.name} failed: ${error.message}`);
    }
  }
  return warnings;
}
function ensureProjectMemory(memoryDir2, name, ssh) {
  const path = projectMemoryPath(memoryDir2, name);
  if (!existsSync2(path)) {
    if (ssh) migrateMemories(memoryDir2, [{ name, serverIds: serverIdsForSsh(ssh) }]);
    if (!existsSync2(path)) writeMemoryFile(path, { project: name, entries: [] });
  }
  return path;
}
function loadProjectMemory(memoryDir2, name) {
  const path = projectMemoryPath(memoryDir2, name);
  if (!existsSync2(path)) return void 0;
  const parsed = JSON.parse(readFileSync2(path, "utf8"));
  if (!parsed || parsed.project !== name) throw new Error("expected an object with the matching project and an entries array");
  return { project: name, entries: parseEntries(parsed.entries) };
}
function formatMemoryEntries(memory2) {
  if (!memory2?.entries.length) return "No entries.";
  return memory2.entries.map((entry) => `[${entry.id}]
${entry.content}`).join("\n\n");
}

// src/catalog.ts
var HOME_CWD = "~";
var LOCAL_FOCUS = "local";
var NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
var CATALOG_VERSION = 2;
var MAX_DISPLAY_LINES = 50;
var DEFAULT_READ_MAX_BYTES = 16 * 1024;
var DEFAULT_EXEC_MAX_BYTES = 8 * 1024;
var DEFAULT_TURN_MAX_BYTES = 32 * 1024;
var MIN_MODEL_OUTPUT_BYTES = 1024;
var HARD_MAX_LINES = 2e3;
var HARD_MAX_BYTES = 50 * 1024;
var SETTING_KEYS = ["displayLines", "readMaxLines", "readMaxBytes", "execMaxLines", "execMaxBytes", "turnMaxBytes"];
function parseForwardSpec(value) {
  const match3 = value.match(/^(\d+):([^:]+):(\d+)$/);
  if (!match3) throw new Error(`Invalid port-forward specification: ${value}; expected LOCAL_PORT:REMOTE_HOST:REMOTE_PORT`);
  const localPort = Number(match3[1]);
  const remoteHost = match3[2];
  const remotePort = Number(match3[3]);
  if (![localPort, remotePort].every((port) => Number.isInteger(port) && port > 0 && port <= 65535)) {
    throw new Error(`Port out of range in forwarding specification: ${value}`);
  }
  return { localPort, remoteHost, remotePort };
}
function parseBoundedInteger(value, label, maximum) {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`${label} must be an integer from 1 to ${maximum}`);
  }
  return parsed;
}
var parseDisplayLines = (value) => parseBoundedInteger(value, "Display lines", MAX_DISPLAY_LINES);
var parseOutputLines = (value, label) => parseBoundedInteger(value, label, HARD_MAX_LINES);
function parseOutputBytes(value, label, maximum = HARD_MAX_BYTES) {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < MIN_MODEL_OUTPUT_BYTES || parsed > maximum) {
    throw new Error(`${label} must be an integer from ${MIN_MODEL_OUTPUT_BYTES} to ${maximum}`);
  }
  return parsed;
}
function normalizeSettings(raw) {
  const settings = {};
  const take = (key, parse2) => {
    if (raw[key] === void 0) return;
    try {
      settings[key] = parse2();
    } catch {
    }
  };
  take("displayLines", () => parseDisplayLines(raw.displayLines));
  take("readMaxLines", () => parseOutputLines(raw.readMaxLines, "Read max lines"));
  take("readMaxBytes", () => parseOutputBytes(raw.readMaxBytes, "Read max bytes"));
  take("execMaxLines", () => parseOutputLines(raw.execMaxLines, "Exec max lines"));
  take("execMaxBytes", () => parseOutputBytes(raw.execMaxBytes, "Exec max bytes"));
  take("turnMaxBytes", () => parseOutputBytes(raw.turnMaxBytes, "Turn max bytes", HARD_MAX_BYTES * 4));
  return settings;
}
function validateProjectName(name) {
  if (typeof name !== "string" || !name) throw new Error("A project name is required");
  if (name === LOCAL_FOCUS) throw new Error(`"${LOCAL_FOCUS}" is reserved for the local machine`);
  if (!NAME_PATTERN.test(name)) {
    throw new Error(`Invalid project name "${name}": use lowercase letters, digits, ".", "_" or "-", starting with a letter or digit (max 64 characters)`);
  }
  return name;
}
var sanitizeName = (value) => value.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 64);
var SSH_OPTIONS_WITH_VALUE = /* @__PURE__ */ new Set(["-p", "-l", "-i", "-J", "-o"]);
function sshPositionals(ssh) {
  const words = shellWords(ssh).slice(1);
  const positional = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (SSH_OPTIONS_WITH_VALUE.has(word)) i++;
    else if (!word.startsWith("-")) positional.push(word);
  }
  return positional;
}
function projectNameForSsh(ssh, taken = [], fallbackIdentity) {
  const used = new Set(taken);
  used.add(LOCAL_FOCUS);
  let base = "";
  try {
    const positional = sshPositionals(ssh);
    if (positional.length === 1 && !positional[0].includes("@")) base = sanitizeName(positional[0]);
    else {
      try {
        const parsed = parseSshCommand(ssh);
        base = sanitizeName(`${parsed.username}-${parsed.host}`);
      } catch {
        base = sanitizeName(fallbackIdentity ?? positional.at(-1) ?? "");
      }
    }
  } catch {
    base = sanitizeName(fallbackIdentity ?? "");
  }
  if (!base) base = "project";
  let name = base;
  for (let n = 2; used.has(name); n++) name = `${base.slice(0, 64 - String(n).length - 1)}-${n}`;
  return name;
}
var oneLine = (value) => value.replace(/\s*[\r\n]+\s*/g, " ").trim();
function normalizeProject(raw) {
  if (!raw || typeof raw !== "object") return void 0;
  const p = raw;
  const ssh = typeof p.ssh === "string" ? p.ssh.trim() : "";
  if (!ssh) return void 0;
  const cwd = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : HOME_CWD;
  const note = typeof p.note === "string" ? oneLine(p.note) : "";
  const local = typeof p.local === "string" ? p.local.trim() : "";
  const forwards = Array.isArray(p.forwards) ? p.forwards.filter((value) => typeof value === "string" && Boolean(value.trim())) : [];
  return {
    ssh,
    cwd,
    ...note ? { note } : {},
    ...p.guard === "readonly" || p.guard === "confirm" ? { guard: p.guard } : {},
    ...local ? { local } : {},
    ...forwards.length ? { forwards } : {}
  };
}
function normalizeCatalog(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const projects = {};
  if (source.projects && typeof source.projects === "object") {
    for (const [name, value] of Object.entries(source.projects)) {
      if (!NAME_PATTERN.test(name) || name === LOCAL_FOCUS) continue;
      const project = normalizeProject(value);
      if (project) projects[name] = project;
    }
  }
  return { projects, ...normalizeSettings(source) };
}
function commandFromEndpointKey(key) {
  const match3 = key.match(/^([^@]+)@(.+):(\d+)$/);
  return match3 ? `ssh ${match3[1]}@${match3[2]} -p ${match3[3]}` : void 0;
}
function migrateV1(raw) {
  const endpoints = {};
  for (const [key, value] of Object.entries(raw.endpoints && typeof raw.endpoints === "object" ? raw.endpoints : {})) {
    if (value && typeof value === "object") endpoints[key] = value;
  }
  if (typeof raw.sshCommand === "string" && raw.sshCommand.trim()) {
    let key = raw.sshCommand;
    try {
      key = cacheId(parseSshCommand(raw.sshCommand));
    } catch {
    }
    endpoints[key] = {
      ...endpoints[key] ?? {},
      sshCommand: raw.sshCommand,
      ...raw.remoteCwd !== void 0 ? { remoteCwd: raw.remoteCwd } : {},
      ...raw.forwards !== void 0 ? { forwards: raw.forwards } : {}
    };
  }
  const legacyMemories = raw.serverMemories && typeof raw.serverMemories === "object" ? raw.serverMemories : {};
  const projects = {};
  const memories = [];
  for (const [key, endpoint] of Object.entries(endpoints)) {
    const ssh = typeof endpoint.sshCommand === "string" && endpoint.sshCommand.trim() || commandFromEndpointKey(key);
    if (!ssh) continue;
    const identity = key.replace(/:\d+$/, "");
    const name = projectNameForSsh(ssh, Object.keys(projects), identity);
    const project = normalizeProject({ ssh, cwd: endpoint.remoteCwd, note: endpoint.note, forwards: endpoint.forwards });
    if (!project) continue;
    projects[name] = project;
    const serverIds = /* @__PURE__ */ new Set([identity]);
    try {
      const parsed = parseSshCommand(ssh);
      serverIds.add(`${parsed.username}@${parsed.host}`);
    } catch {
    }
    const legacy = [typeof endpoint.memory === "string" ? endpoint.memory : void 0, ...[...serverIds].map((id) => legacyMemories[id])].find((value) => typeof value === "string" && Boolean(value.trim()));
    memories.push({ name, serverIds: [...serverIds], ...legacy ? { legacy: legacy.trim() } : {} });
  }
  return { catalog: { projects, ...normalizeSettings(raw) }, memories };
}
var emptyCatalog = () => ({ projects: {} });
function readRaw(file) {
  let text2;
  try {
    text2 = readFileSync3(file, "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? {} : { error: error.message };
  }
  try {
    const raw = JSON.parse(text2);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "expected a JSON object" };
    return { raw };
  } catch (error) {
    return { error: error.message };
  }
}
var isV1Shape = (raw) => raw.version === void 0 && Object.keys(raw).length > 0;
function backupPath(file) {
  return file.replace(/\.json$/, "") + ".v1.backup.json";
}
function loadCatalog(file) {
  const { raw } = readRaw(file);
  if (!raw) return emptyCatalog();
  if (raw.version === CATALOG_VERSION) return normalizeCatalog(raw);
  if (raw.version === void 0) return migrateV1(raw).catalog;
  return emptyCatalog();
}
function saveCatalog(file, catalog) {
  const { raw, error } = readRaw(file);
  if (error) throw new Error(`${file} is not valid JSON (${error}); fix or remove it before saving`);
  if (raw && raw.version !== void 0 && raw.version !== CATALOG_VERSION) throw new Error(`${file} was written by a newer version (version ${String(raw.version)})`);
  if (raw && isV1Shape(raw) && !existsSync3(backupPath(file))) copyFileSync(file, backupPath(file));
  const normalized = normalizeCatalog(catalog);
  const out = { version: CATALOG_VERSION, projects: normalized.projects };
  for (const key of SETTING_KEYS) if (normalized[key] !== void 0) out[key] = normalized[key];
  atomicWriteFileSync(file, JSON.stringify(out, null, 2) + "\n");
}
function sshFromArg(value) {
  const trimmed = value.trim();
  return trimmed === "ssh" || trimmed.startsWith("ssh ") ? trimmed : `ssh ${trimmed}`;
}
var PROJECT_FIELDS = ["ssh", "cwd", "note", "guard", "local", "forwards"];
function applyProjectFields(base, fields) {
  const next = { ssh: base?.ssh ?? "", cwd: base?.cwd ?? "", ...base?.note ? { note: base.note } : {}, ...base?.guard ? { guard: base.guard } : {}, ...base?.local ? { local: base.local } : {}, ...base?.forwards ? { forwards: base.forwards } : {} };
  if (fields.ssh !== void 0) {
    const ssh = sshFromArg(fields.ssh);
    if (ssh === "ssh") throw new Error("ssh must name a host, for example ssh user@host -p 22 or an alias from ~/.ssh/config");
    parseSshCommand(ssh);
    next.ssh = ssh;
  }
  if (fields.cwd !== void 0) {
    if (!fields.cwd.trim()) throw new Error("cwd cannot be empty; use ~ for the remote home directory");
    next.cwd = fields.cwd.trim();
  }
  const optional = (key, value) => {
    if (value === void 0) return;
    const text2 = key === "note" ? oneLine(value) : value.trim();
    if (text2) next[key] = text2;
    else delete next[key];
  };
  optional("note", fields.note);
  optional("local", fields.local);
  if (fields.guard !== void 0) {
    const guard = fields.guard.trim().toLowerCase();
    if (!guard) delete next.guard;
    else if (guard === "readonly" || guard === "confirm") next.guard = guard;
    else throw new Error(`guard must be "readonly" or "confirm" (empty clears it)`);
  }
  if (fields.forwards !== void 0) {
    const values = fields.forwards.split(/[\s,]+/).filter(Boolean);
    values.forEach(parseForwardSpec);
    if (values.length) next.forwards = values;
    else delete next.forwards;
  }
  if (!next.ssh) throw new Error("ssh is required");
  if (!next.cwd) throw new Error("cwd is required (use ~ for the remote home directory)");
  return next;
}
function parseAddArgs(rest) {
  const words = shellWords(rest);
  if (words.length < 3) throw new Error('Usage: /remote add NAME SSH CWD [NOTE...]  (quote a full ssh command, for example "ssh -p 2222 me@host")');
  const [name, ssh, cwd, ...note] = words;
  return { name, fields: { ssh, cwd, ...note.length ? { note: note.join(" ") } : {} } };
}
function parseEditArgs(rest) {
  const [name, ...words] = shellWords(rest);
  if (!name || !words.length) throw new Error(`Usage: /remote edit NAME key=value...  (keys: ${PROJECT_FIELDS.join(", ")}; "key=" clears it)`);
  const values = {};
  let current;
  for (const word of words) {
    const at = word.indexOf("=");
    const key = at < 0 ? "" : word.slice(0, at);
    if (PROJECT_FIELDS.includes(key)) {
      current = values[key] = [];
      if (word.slice(at + 1)) current.push(word.slice(at + 1));
    } else if (current) current.push(word);
    else throw new Error(`Expected key=value with key one of ${PROJECT_FIELDS.join(", ")}: ${word}`);
  }
  const fields = {};
  for (const [key, parts] of Object.entries(values)) fields[key] = parts.join(" ");
  return { name, fields };
}
function unknownProjectMessage(catalog, query) {
  const needle = query.trim().toLowerCase();
  const candidates = needle ? Object.entries(catalog.projects).filter(([name, p]) => [name, p.ssh, p.note ?? ""].some((text2) => text2.toLowerCase().includes(needle))).slice(0, 5) : [];
  if (!candidates.length) return `No remote project named "${query}". Use remote(action="list") to see saved projects.`;
  const list2 = candidates.map(([name, p]) => `${name} (${p.ssh}, ${p.cwd})`).join("; ");
  return `No remote project named "${query}". Did you mean: ${list2}? Use the exact name.`;
}

// claude-code/src/paths.ts
import { tmpdir, homedir as homedir2 } from "node:os";
import { join as join3 } from "node:path";
function usableDir(value) {
  const text2 = value?.trim();
  if (!text2 || text2.includes("${")) return void 0;
  return text2 === "~" ? homedir2() : text2.startsWith("~/") ? join3(homedir2(), text2.slice(2)) : text2;
}
var stateDir = () => usableDir(process.env.SSH_REMOTE_STATE_DIR) ?? (process.env.PI_CODING_AGENT_DIR?.trim() || join3(homedir2(), ".pi", "agent"));
var configFile = (dir) => join3(dir, "ssh-remote-config.json");
var memoryDir = (dir) => join3(dir, "ssh-remote-memories");
var CONFIG_FILE = configFile(stateDir());
var MEMORY_DIR = memoryDir(stateDir());
var KNOWN_HOSTS_FILE = join3(stateDir(), "ssh-remote-known-hosts.json");
var runtimeDir = () => join3(process.env.XDG_RUNTIME_DIR || tmpdir(), `ssh-remote-claude-${process.getuid?.() ?? "user"}`);
var sessionFile = (claudePid2) => join3(runtimeDir(), `${claudePid2}.json`);
var hookFile = (claudePid2) => join3(runtimeDir(), `${claudePid2}.hook.json`);

// claude-code/src/format.ts
var NO_PROJECTS_HINT = "No remote projects are saved. Ask the user for name, ssh command and directory, or let them run: ssh-remote add NAME SSH CWD";
function formatSavedList(projects, stateOf, empty = NO_PROJECTS_HINT) {
  const names = Object.keys(projects);
  if (!names.length) return empty;
  return names.map((name) => {
    const project = projects[name];
    const session = stateOf(name);
    const state = session ? session.connected ? "connected" : "disconnected" : "saved";
    const line = `${name} | ${project.ssh} | ${session?.cwd ?? project.cwd} | ${state} | ${project.note ?? ""}`.replace(/ \| $/, "");
    const extra = [project.guard ? `guard: ${project.guard}` : "", project.local ? `local: ${project.local}` : ""].filter(Boolean);
    return extra.length ? `${line}
  ${extra.join("; ")}` : line;
  }).join("\n");
}
function formatStatusline(projects) {
  if (!projects.length) return "";
  const items = projects.map((p) => `${p.name}${p.connected ? "\u25CF" : "\u25CB"}${p.guard === "readonly" ? "(ro)" : p.guard === "confirm" ? "(confirm)" : ""}`);
  return `ssh: ${items.join(" ")}`;
}

// src/truncate.ts
var DEFAULT_MAX_BYTES = 50 * 1024;

// claude-code/src/text.ts
var SESSION_RULE = "ssh-remote plugin: for saved remote SSH projects use its tools (mcp__plugin_ssh-remote_ssh__*). If they are missing or keep failing, tell the user (in the terminal app, /mcp reconnects them); do not work around them with ssh or scp in Bash.";

// claude-code/src/state.ts
import { mkdirSync as mkdirSync2, readdirSync, readFileSync as readFileSync4, unlinkSync as unlinkSync2 } from "node:fs";
var alive = (pid) => {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};
function readSessionState(claudePid2) {
  try {
    const state = JSON.parse(readFileSync4(sessionFile(claudePid2), "utf8"));
    return alive(state.serverPid) ? state : void 0;
  } catch {
    return void 0;
  }
}
function writeHookFile(file) {
  mkdirSync2(runtimeDir(), { recursive: true, mode: 448 });
  atomicWriteFileSync(hookFile(file.claudePid), JSON.stringify(file) + "\n", 384);
}
function pruneHookFiles(keepPid) {
  try {
    for (const name of readdirSync(runtimeDir())) {
      const pid = /^(\d+)\.hook\.json$/.exec(name)?.[1];
      if (pid && Number(pid) !== keepPid && !alive(Number(pid))) {
        try {
          unlinkSync2(hookFile(Number(pid)));
        } catch {
        }
      }
    }
  } catch {
  }
}

// claude-code/src/cli.ts
var USAGE = `Usage: ssh-remote [list]
       ssh-remote add NAME SSH CWD [NOTE...]
       ssh-remote edit NAME key=value...    (keys: ssh, cwd, note, guard, local, forwards; "key=" clears it)
       ssh-remote remove NAME
       ssh-remote memory NAME
       ssh-remote status                    (this Claude Code session's projects)
       ssh-remote statusline                (one line for Claude Code's statusLine command)
       ssh-remote session-start             (used by the plugin's SessionStart hook)
       ssh-remote help`;
var UsageError = class extends Error {
};
var claudePid = () => {
  const pid = Number(process.env.CLAUDE_PID);
  return Number.isInteger(pid) && pid > 0 ? pid : void 0;
};
var currentSession = (pid = claudePid()) => pid ? readSessionState(pid) : void 0;
var resolveStateDir = (session) => session?.stateDir || stateDir();
var asArgString = (words) => words.map(quote).join(" ");
var forCli = (error) => {
  if (error instanceof UsageError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const cli = message.replace(/\/remote /g, "ssh-remote ");
  return /^Usage:/.test(cli) ? new UsageError(cli) : new Error(cli);
};
function list(session, dir) {
  const catalog = loadCatalog(configFile(dir));
  const inSession = new Map((session?.projects ?? []).map((p) => [p.name, p]));
  return `State: ${dir}
${formatSavedList(catalog.projects, (name) => inSession.get(name), "No remote projects are saved. Add one with: ssh-remote add NAME SSH CWD")}`;
}
var GUARD_NOTE = "Guard changes apply to the running Claude Code session at once.";
function add(words, dir) {
  const { name, fields } = parseAddArgs(asArgString(words));
  validateProjectName(name);
  const catalog = loadCatalog(configFile(dir));
  if (catalog.projects[name]) throw new Error(`Project "${name}" already exists; use ssh-remote edit ${name} key=value...`);
  const project = applyProjectFields(void 0, fields);
  catalog.projects[name] = project;
  saveCatalog(configFile(dir), catalog);
  return `Saved remote project ${name} (${project.ssh}, ${project.cwd}). Ask Claude to connect it (remote connect ${name}).`;
}
function edit(words, dir, session) {
  const { name, fields } = parseEditArgs(asArgString(words));
  const catalog = loadCatalog(configFile(dir));
  const existing = catalog.projects[name];
  if (!existing) throw new Error(unknownProjectMessage(catalog, name));
  const updated = applyProjectFields(existing, fields);
  if (updated.ssh !== existing.ssh && session?.projects.some((p) => p.name === name && p.connected)) {
    throw new Error(`Project ${name} is connected; disconnect it before changing ssh`);
  }
  catalog.projects[name] = updated;
  saveCatalog(configFile(dir), catalog);
  const guardNote = fields.guard !== void 0 ? ` ${GUARD_NOTE}` : "";
  return `Updated remote project ${name} (${updated.ssh}, ${updated.cwd}${updated.note ? `; ${updated.note}` : ""}).${guardNote}`;
}
function remove(words, dir) {
  if (words.length !== 1) throw new UsageError("Usage: ssh-remote remove NAME");
  const name = words[0];
  const catalog = loadCatalog(configFile(dir));
  if (!catalog.projects[name]) throw new Error(unknownProjectMessage(catalog, name));
  delete catalog.projects[name];
  saveCatalog(configFile(dir), catalog);
  return `Removed remote project ${name}; its memory file was kept. A running Claude Code session keeps its connection to it until it disconnects or ends.`;
}
function memory(words, dir) {
  if (words.length !== 1) throw new UsageError("Usage: ssh-remote memory NAME");
  const name = words[0];
  const catalog = loadCatalog(configFile(dir));
  const project = catalog.projects[name];
  if (!project) throw new Error(unknownProjectMessage(catalog, name));
  const path = ensureProjectMemory(memoryDir(dir), name, project.ssh);
  let entries;
  try {
    entries = loadProjectMemory(memoryDir(dir), name);
  } catch (error) {
    throw new Error(`Invalid project-memory JSON at ${path}: ${error.message}`);
  }
  return `Memory for ${name}: ${path}
${formatMemoryEntries(entries)}`;
}
function status(session) {
  if (!session) return "No ssh-remote session for this Claude Code process.";
  const rows = session.projects.map((p) => `${p.name} | ${p.cwd} | ${p.connected ? "connected" : "disconnected"}${p.guard ? ` | guard: ${p.guard}` : ""}`);
  return [`State: ${session.stateDir}`, ...rows.length ? rows : ["No projects connected in this session yet."]].join("\n");
}
var drainStdin = (ms) => new Promise((resolve2) => {
  if (process.stdin.isTTY) return resolve2();
  const done = () => {
    clearTimeout(timer);
    process.stdin.destroy();
    resolve2();
  };
  const timer = setTimeout(done, ms);
  process.stdin.on("data", () => {
  });
  process.stdin.on("end", done);
  process.stdin.on("error", done);
  process.stdin.resume();
});
async function statusline() {
  try {
    await drainStdin(50);
    const session = currentSession(claudePid() ?? process.ppid);
    const line = session ? formatStatusline(session.projects) : "";
    if (line) process.stdout.write(`${line}
`);
  } catch {
  }
}
var readStdin = (ms) => new Promise((resolve2) => {
  if (process.stdin.isTTY) return resolve2("");
  let data = "";
  const done = () => {
    clearTimeout(timer);
    process.stdin.destroy();
    resolve2(data);
  };
  const timer = setTimeout(done, ms);
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    data += chunk;
  });
  process.stdin.on("end", done);
  process.stdin.on("error", done);
  process.stdin.resume();
});
var text = (value) => typeof value === "string" && value ? value : void 0;
async function sessionStart() {
  try {
    let input = {};
    try {
      input = JSON.parse(await readStdin(1e3)) ?? {};
    } catch {
    }
    const pid = claudePid();
    const source = text(input.source);
    const transcriptPath = text(input.transcript_path);
    if (pid) {
      if (transcriptPath) writeHookFile({ version: 1, claudePid: pid, sessionId: text(input.session_id) ?? null, transcriptPath, source: source ?? null, at: Date.now() });
      pruneHookFiles(pid);
      const session = source === "clear" || source === "resume" || source === "compact" ? currentSession(pid) : void 0;
      if (session) process.kill(session.serverPid, source === "compact" ? "SIGUSR2" : "SIGUSR1");
    }
  } catch {
  }
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: SESSION_RULE } })}
`);
}
async function main(argv) {
  const [command = "list", ...rest] = argv;
  if (command === "help" || command === "--help" || command === "-h") {
    console.log(USAGE);
    return 0;
  }
  if (command === "statusline") {
    await statusline();
    return 0;
  }
  if (command === "session-start") {
    await sessionStart();
    return 0;
  }
  const session = currentSession();
  const dir = resolveStateDir(session);
  try {
    switch (command) {
      case "list":
        console.log(list(session, dir));
        return 0;
      case "add":
        console.log(add(rest, dir));
        return 0;
      case "edit":
        console.log(edit(rest, dir, session));
        return 0;
      case "remove":
        console.log(remove(rest, dir));
        return 0;
      case "memory":
        console.log(memory(rest, dir));
        return 0;
      case "status":
        console.log(status(session));
        return 0;
      default:
        throw new UsageError(`Unknown command "${command}".
${USAGE}`);
    }
  } catch (error) {
    const failure = forCli(error);
    console.error(`ssh-remote: ${failure.message}`);
    return failure instanceof UsageError ? 2 : 1;
  }
}
process.exitCode = await main(process.argv.slice(2));
