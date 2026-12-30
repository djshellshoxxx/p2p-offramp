/** Read the maintained literal definitions without importing or executing historical source. */
import { types } from 'node:util';
import { createScanner, tokenIsIdentifierOrKeyword } from 'typescript/unstable/ast/scanner';
import { SyntaxKind as K, TokenFlags } from 'typescript/unstable/ast';
import { CLAIM_COPY_BINDINGS } from '../../packages/claims/index.ts';

const MAX_SOURCE_BYTES = 1048576;
const nativeGetPrototypeOf = Object.getPrototypeOf;
const nativeHasOwn = Object.hasOwn;
const nativeKeys = Object.keys;
const nativeFreeze = Object.freeze;
const nativeCreate = Object.create;
const nativeApply = Reflect.apply;
const TypedArrayProto = nativeGetPrototypeOf(Uint8Array.prototype);
const getTypedArrayBuffer = Object.getOwnPropertyDescriptor(TypedArrayProto, 'buffer').get;
const getTypedArrayByteOffset = Object.getOwnPropertyDescriptor(TypedArrayProto, 'byteOffset').get;
const getTypedArrayByteLength = Object.getOwnPropertyDescriptor(TypedArrayProto, 'byteLength').get;
const typedArrayAt = TypedArrayProto.at;
const typedArraySet = TypedArrayProto.set;
const getArrayBufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
const getArrayBufferDetached = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached').get;
const NativeUint8Array = Uint8Array;
const utf8Decoder = new TextDecoder('utf-8', Object.assign(nativeCreate(null), { fatal: true, ignoreBOM: false }));
const utf8Decode = TextDecoder.prototype.decode;

const refuse = () => { throw Error('DOCS_STALE'); };

function copySourceBytes(bytes) {
  if (!bytes || typeof bytes !== 'object' || types.isProxy(bytes) || !types.isUint8Array(bytes)) return refuse();
  const proto = nativeGetPrototypeOf(bytes);
  if (proto !== Uint8Array.prototype && proto !== Buffer.prototype) return refuse();
  let buffer, byteOffset, byteLength;
  try {
    buffer = nativeApply(getTypedArrayBuffer, bytes, []);
    byteOffset = nativeApply(getTypedArrayByteOffset, bytes, []);
    byteLength = nativeApply(getTypedArrayByteLength, bytes, []);
    nativeApply(typedArrayAt, bytes, [0]);
  } catch {
    return refuse();
  }
  if (!buffer || typeof buffer !== 'object' || types.isProxy(buffer) || nativeGetPrototypeOf(buffer) !== ArrayBuffer.prototype) {
    return refuse();
  }
  let detached, totalBytes;
  try {
    detached = nativeApply(getArrayBufferDetached, buffer, []);
    totalBytes = nativeApply(getArrayBufferByteLength, buffer, []);
  } catch {
    return refuse();
  }
  if (detached || !Number.isSafeInteger(byteOffset) || !Number.isSafeInteger(byteLength) || byteOffset < 0 || byteLength < 0 || byteLength > MAX_SOURCE_BYTES || byteOffset + byteLength > totalBytes) {
    return refuse();
  }
  const owned = new NativeUint8Array(byteLength);
  nativeApply(typedArraySet, owned, [new NativeUint8Array(buffer, byteOffset, byteLength)]);
  return owned;
}

function tokenEndsExpression(kind) {
  return (
    kind === K.Identifier ||
    kind === K.NumericLiteral ||
    kind === K.BigIntLiteral ||
    kind === K.StringLiteral ||
    kind === K.RegularExpressionLiteral ||
    kind === K.NoSubstitutionTemplateLiteral ||
    kind === K.TemplateTail ||
    kind === K.TrueKeyword ||
    kind === K.FalseKeyword ||
    kind === K.NullKeyword ||
    kind === K.ThisKeyword ||
    kind === K.SuperKeyword ||
    kind === K.CloseBracketToken ||
    kind === K.CloseBraceToken ||
    kind === K.PlusPlusToken ||
    kind === K.MinusMinusToken
  );
}

function isExprBracePrefix(prevToken, top, hasPrecedingLineBreak) {
  switch (prevToken) {
    case K.OpenParenToken:
      return top === 'paren';
    case K.OpenBracketToken:
    case K.TemplateHead:
    case K.TemplateMiddle:
    case K.EqualsToken:
    case K.PlusEqualsToken:
    case K.MinusEqualsToken:
    case K.AsteriskEqualsToken:
    case K.AsteriskAsteriskEqualsToken:
    case K.SlashEqualsToken:
    case K.PercentEqualsToken:
    case K.LessThanLessThanEqualsToken:
    case K.GreaterThanGreaterThanEqualsToken:
    case K.GreaterThanGreaterThanGreaterThanEqualsToken:
    case K.AmpersandEqualsToken:
    case K.BarEqualsToken:
    case K.CaretEqualsToken:
    case K.BarBarEqualsToken:
    case K.AmpersandAmpersandEqualsToken:
    case K.QuestionQuestionEqualsToken:
    case K.QuestionToken:
    case K.AwaitKeyword:
    case K.DotDotDotToken:
    case K.PlusToken:
    case K.MinusToken:
    case K.AsteriskToken:
    case K.SlashToken:
    case K.PercentToken:
    case K.AsteriskAsteriskToken:
    case K.AmpersandAmpersandToken:
    case K.BarBarToken:
    case K.QuestionQuestionToken:
    case K.EqualsEqualsToken:
    case K.ExclamationEqualsToken:
    case K.EqualsEqualsEqualsToken:
    case K.ExclamationEqualsEqualsToken:
    case K.LessThanToken:
    case K.LessThanEqualsToken:
    case K.GreaterThanToken:
    case K.GreaterThanEqualsToken:
    case K.AmpersandToken:
    case K.BarToken:
    case K.CaretToken:
    case K.TildeToken:
    case K.ExclamationToken:
    case K.TypeOfKeyword:
    case K.VoidKeyword:
    case K.DeleteKeyword:
    case K.InKeyword:
    case K.InstanceOfKeyword:
      return true;
    case K.ReturnKeyword:
    case K.ThrowKeyword:
    case K.YieldKeyword:
      return !hasPrecedingLineBreak;
    case K.CommaToken:
    case K.ColonToken:
      return top === 'expr-brace' || top === 'paren' || top === 'bracket' || top === 'tmpl';
    default:
      return false;
  }
}

export function claimCopyTextsFromSource(bytes) {
  const owned = copySourceBytes(bytes);
  let source;
  try {
    source = nativeApply(utf8Decode, utf8Decoder, [owned]);
  } catch {
    return refuse();
  }
  const scanner = createScanner(true, undefined, source);
  let token, steps = 0, properties = 0;
  const checkFlags = () => {
    if (scanner.getTokenFlags() & (TokenFlags.Unterminated | TokenFlags.ContainsInvalidEscape | TokenFlags.Octal)) {
      return refuse();
    }
  };
  const next = () => {
    if (++steps > 65536) return refuse();
    token = scanner.scan();
    checkFlags();
    return token;
  };
  const expect = kind => { if (token !== kind) return refuse(); next(); };

  function expectBindingNotDefinitions() {
    if (token !== K.Identifier || scanner.getTokenValue() === 'definitions') return refuse();
    next();
  }

  function parseNamedImports() {
    expect(K.OpenBraceToken);
    while (token !== K.CloseBraceToken) {
      if (token === K.TypeKeyword) {
        next();
        if (token === K.AsKeyword) {
          // `import { type as local }`
          next();
          expectBindingNotDefinitions();
        } else if (token === K.CommaToken || token === K.CloseBraceToken) {
          // `import { type }`
        } else {
          if (!(token === K.StringLiteral || tokenIsIdentifierOrKeyword(token))) return refuse();
          const imported = scanner.getTokenValue();
          next();
          if (token === K.AsKeyword) {
            next();
            expectBindingNotDefinitions();
          } else if (imported === 'definitions') {
            return refuse();
          }
        }
      } else {
        if (!(token === K.StringLiteral || tokenIsIdentifierOrKeyword(token))) return refuse();
        const imported = scanner.getTokenValue();
        next();
        if (token === K.AsKeyword) {
          next();
          expectBindingNotDefinitions();
        } else if (imported === 'definitions') {
          return refuse();
        }
      }
      if (token === K.CommaToken) {
        next();
        continue;
      }
      if (token !== K.CloseBraceToken) return refuse();
    }
    expect(K.CloseBraceToken);
  }

  function parseImportDeclaration() {
    expect(K.ImportKeyword);
    if (token === K.StringLiteral) {
      next();
      if (token === K.SemicolonToken) next();
      return;
    }
    if (token === K.TypeKeyword) next();
    if (token === K.AsteriskToken) {
      next();
      expect(K.AsKeyword);
      expectBindingNotDefinitions();
    } else if (token === K.OpenBraceToken) {
      parseNamedImports();
    } else {
      expectBindingNotDefinitions();
      if (token === K.CommaToken) {
        next();
        if (token === K.AsteriskToken) {
          next();
          expect(K.AsKeyword);
          expectBindingNotDefinitions();
        } else if (token === K.OpenBraceToken) {
          parseNamedImports();
        } else {
          return refuse();
        }
      }
    }
    if (token !== K.FromKeyword) return refuse();
    next();
    expect(K.StringLiteral);
    if (token === K.SemicolonToken) next();
  }

  function literal(depth) {
    if (depth > 4) return refuse();
    if (token === K.StringLiteral) {
      const value = scanner.getTokenValue();
      if (value.length > 8192) return refuse();
      next();
      return value;
    }
    if (token !== K.OpenBraceToken) return refuse();
    next();
    const value = nativeCreate(null);
    while (token !== K.CloseBraceToken) {
      if (++properties > 4096 || !(token === K.StringLiteral || tokenIsIdentifierOrKeyword(token))) return refuse();
      const key = scanner.getTokenValue();
      if (!key || key.length > 160 || nativeHasOwn(value, key)) return refuse();
      next();
      expect(K.ColonToken);
      value[key] = literal(depth + 1);
      if (token !== K.CommaToken) {
        if (token !== K.CloseBraceToken) return refuse();
        break;
      }
      next();
    }
    next();
    return value;
  }

  // Strict closed preamble: only import declarations may precede the single top-level `const definitions = ... as const;`.
  next();
  while (token === K.ImportKeyword) {
    parseImportDeclaration();
  }
  expect(K.ConstKeyword);
  if (token !== K.Identifier || scanner.getTokenValue() !== 'definitions') return refuse();
  next();
  expect(K.EqualsToken);
  const definitions = literal(0);
  expect(K.AsKeyword);
  expect(K.ConstKeyword);
  if (token !== K.SemicolonToken) return refuse();

  // Scan the remainder with regex, template, and ASI awareness to refuse duplicate/hoisted/destructured `definitions` declarations.
  const stack = [];
  let prevToken = K.SemicolonToken;
  let prevCanEndExpr = false;
  let declKind = 0;
  let expectBinding = false;
  let varSeen = false;
  while (next() !== K.EndOfFile) {
    if ((token === K.SlashToken || token === K.SlashEqualsToken) && !prevCanEndExpr) {
      token = scanner.reScanSlashToken();
      checkFlags();
    }
    if (varSeen) {
      varSeen = false;
      if (token === K.Identifier && scanner.getTokenValue() === 'definitions') return refuse();
    }
    if (token === K.VarKeyword && prevToken !== K.DotToken && prevToken !== K.QuestionDotToken) {
      varSeen = true;
    }

    if (token === K.OpenBraceToken) {
      if (stack.length === 0 && expectBinding) {
        expectBinding = false;
        stack.push('decl-brace');
      } else {
        const top = stack.length > 0 ? stack[stack.length - 1] : undefined;
        stack.push(isExprBracePrefix(prevToken, top, scanner.hasPrecedingLineBreak()) ? 'expr-brace' : 'block');
      }
      prevToken = token;
      prevCanEndExpr = false;
      continue;
    }
    if (token === K.OpenBracketToken) {
      if (stack.length === 0 && expectBinding) {
        expectBinding = false;
        stack.push('decl-bracket');
      } else {
        stack.push('bracket');
      }
      prevToken = token;
      prevCanEndExpr = false;
      continue;
    }
    if (token === K.OpenParenToken) {
      if (stack.length === 0) expectBinding = false;
      const isStmtHeader = prevToken === K.IfKeyword || prevToken === K.WhileKeyword || prevToken === K.ForKeyword || prevToken === K.WithKeyword || prevToken === K.SwitchKeyword || prevToken === K.CatchKeyword;
      stack.push(isStmtHeader ? 'stmt-paren' : 'paren');
      prevToken = token;
      prevCanEndExpr = false;
      continue;
    }
    if (token === K.TemplateHead) {
      if (stack.length === 0) expectBinding = false;
      stack.push('tmpl');
      prevToken = token;
      prevCanEndExpr = false;
      continue;
    }
    if (token === K.CloseBraceToken) {
      const top = stack.pop();
      if (top === 'tmpl') {
        token = scanner.reScanTemplateToken(false);
        checkFlags();
        if (token === K.TemplateMiddle) {
          stack.push('tmpl');
          prevCanEndExpr = false;
        } else {
          prevCanEndExpr = true;
        }
      } else if (top === 'expr-brace' || top === 'decl-brace') {
        prevCanEndExpr = true;
      } else if (top === 'block') {
        prevCanEndExpr = false;
      } else {
        return refuse();
      }
      prevToken = token;
      continue;
    }
    if (token === K.CloseParenToken) {
      const top = stack.pop();
      if (top !== 'paren' && top !== 'stmt-paren') return refuse();
      prevToken = token;
      prevCanEndExpr = top === 'paren';
      continue;
    }
    if (token === K.CloseBracketToken) {
      const top = stack.pop();
      if (top !== 'bracket' && top !== 'decl-bracket') return refuse();
      prevToken = token;
      prevCanEndExpr = true;
      continue;
    }

    if (stack.length > 0) {
      if (stack[0] === 'decl-brace' || stack[0] === 'decl-bracket') {
        if (token === K.Identifier && scanner.getTokenValue() === 'definitions') return refuse();
      }
      prevToken = token;
      prevCanEndExpr = tokenEndsExpression(token);
      continue;
    }

    if (declKind && !expectBinding && scanner.hasPrecedingLineBreak() && prevToken !== K.CommaToken) {
      declKind = 0;
    }
    const afterMemberOrTypeOp = prevToken === K.DotToken || prevToken === K.QuestionDotToken || prevToken === K.AsKeyword || prevToken === K.LessThanToken;
    if (!afterMemberOrTypeOp && (token === K.ConstKeyword || token === K.LetKeyword || token === K.VarKeyword || token === K.FunctionKeyword || token === K.ClassKeyword)) {
      declKind = token;
      expectBinding = true;
    } else if (declKind && token === K.CommaToken) {
      expectBinding = true;
    } else if (token === K.SemicolonToken) {
      declKind = 0;
      expectBinding = false;
    } else if (expectBinding) {
      expectBinding = false;
      if (token === K.Identifier && scanner.getTokenValue() === 'definitions') return refuse();
    }
    prevToken = token;
    prevCanEndExpr = tokenEndsExpression(token);
  }
  if (stack.length !== 0) return refuse();

  const texts = nativeCreate(null);
  for (const key of nativeKeys(CLAIM_COPY_BINDINGS)) {
    const [group, name] = key.split('.');
    const groupObj = nativeHasOwn(definitions, group) ? definitions[group] : undefined;
    if (!groupObj || typeof groupObj !== 'object' || !nativeHasOwn(groupObj, name)) return refuse();
    const entry = groupObj[name];
    let value;
    if (typeof entry === 'string') {
      value = entry;
    } else if (entry && typeof entry === 'object' && nativeHasOwn(entry, 'source') && typeof entry.source === 'string') {
      value = entry.source;
    } else {
      return refuse();
    }
    if (!value.length || value.length > 8192) return refuse();
    texts[key] = value;
  }
  return nativeFreeze(texts);
}


