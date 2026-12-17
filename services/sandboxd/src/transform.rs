//! Source transform that turns one REPL turn into a segment of a single accumulating
//! psychoscript program — the mechanism that lets top-level bindings persist across turns.
//!
//! psychoscript's `Session` keeps the state of its top-level program, but every
//! `eval_module` turn runs in its own module scope, so a `let` from one turn is invisible to
//! the next. sandboxd therefore accumulates the transformed turns into one program:
//!
//! - top-level `let` / `const` / `var` declarations lose their keyword and become assignments;
//!   the names are predeclared once in a generated `var` header, so every turn reads and writes
//!   the same cells, closures included, and redeclaring a name reassigns it;
//! - top-level `function` and `class` declarations become assignments of a named function or
//!   class expression to the same predeclared names;
//! - each segment runs inside an async arrow in the generated program, so a top-level
//!   `return` ends only that turn, and top-level `await` keeps working;
//! - a trailing expression statement is rewritten to capture the turn's completion value,
//!   the way a REPL reports `1 + 2` as `3`.
//!
//! Only direct children of the program body are rewritten; declarations inside blocks,
//! loops and functions keep their ordinary scoping. Known divergences from a native
//! cell-based REPL: `const` bindings can be reassigned, an earlier closure observes a later
//! redeclaration of a name it captures (one shared cell, not a fresh cell per turn), and a
//! function cannot be called above its declaration point within the same turn (no hoisting
//! across the assignment form). Unparseable source is passed through unchanged so the
//! runtime reports the real syntax error.

use oxc_allocator::Allocator;
use oxc_ast::ast::{BindingPattern, ExpressionStatement, Statement, VariableDeclarationKind};
use oxc_parser::{ParseOptions, Parser};
use oxc_span::{GetSpan, SourceType};

/// The transformed segment plus the top-level names it declares.
#[derive(Clone, Debug)]
pub struct TransformedTurn {
    pub source: String,
    pub names: Vec<String>,
}

struct Edit {
    start: usize,
    end: usize,
    text: String,
}

fn collect_pattern_names(pattern: &BindingPattern<'_>, out: &mut Vec<String>) {
    match pattern {
        BindingPattern::BindingIdentifier(id) => out.push(id.name.to_string()),
        BindingPattern::ObjectPattern(pat) => {
            for prop in &pat.properties {
                collect_pattern_names(&prop.value, out);
            }
        }
        BindingPattern::ArrayPattern(pat) => {
            for element in pat.elements.iter().flatten() {
                collect_pattern_names(element, out);
            }
        }
        BindingPattern::AssignmentPattern(pat) => collect_pattern_names(&pat.left, out),
    }
}

/// Rewrites one REPL turn. `typescript` parses erasable TypeScript annotations away.
pub fn transform_turn(source: &str, typescript: bool) -> TransformedTurn {
    let allocator = Allocator::default();
    let source_type = if typescript {
        SourceType::mjs().with_typescript(true)
    } else {
        SourceType::mjs()
    };
    let ret = Parser::new(&allocator, source, source_type)
        .with_options(ParseOptions {
            allow_return_outside_function: true,
            ..Default::default()
        })
        .parse();
    if !ret.diagnostics.is_empty() {
        return TransformedTurn {
            source: source.to_string(),
            names: Vec::new(),
        };
    }
    let program = &ret.program;
    let mut edits: Vec<Edit> = Vec::new();
    let mut names: Vec<String> = Vec::new();
    let last_index = program.body.len().saturating_sub(1);

    for (index, stmt) in program.body.iter().enumerate() {
        match stmt {
            Statement::VariableDeclaration(decl) => {
                let keyword_len = match decl.kind {
                    VariableDeclarationKind::Var | VariableDeclarationKind::Let => 3,
                    VariableDeclarationKind::Const => 5,
                    // `using` / `await using` keep their declaration form (and scope).
                    _ => continue,
                };
                let start = decl.span.start as usize;
                // Remove the keyword plus one following space, so `let x` becomes `x`,
                // not ` x`.
                let mut keyword_end = start + keyword_len;
                if source.as_bytes().get(keyword_end) == Some(&b' ') {
                    keyword_end += 1;
                }
                edits.push(Edit {
                    start,
                    end: keyword_end,
                    text: String::new(),
                });
                // Erasable TypeScript annotations on the declarators cannot survive the
                // keyword removal (`const n: number = 3` would become a label), so strip
                // each declarator's `: Type` (and definite-assignment `!`) here; the
                // runtime's TypeScript mode handles annotations everywhere else.
                for declarator in &decl.declarations {
                    let id_end = declarator.id.span().end as usize;
                    if let Some(annotation) = &declarator.type_annotation {
                        edits.push(Edit {
                            start: id_end,
                            end: annotation.span.end as usize,
                            text: String::new(),
                        });
                    } else if declarator.definite {
                        edits.push(Edit {
                            start: id_end,
                            end: id_end + 1,
                            text: String::new(),
                        });
                    }
                }
                let destructuring = decl
                    .declarations
                    .iter()
                    .any(|d| !matches!(d.id, BindingPattern::BindingIdentifier(_)));
                if destructuring {
                    // `{a} = obj;` alone would parse as a block; parenthesize the statement.
                    edits.push(Edit {
                        start,
                        end: start,
                        text: "(".into(),
                    });
                    // The declaration span covers a trailing semicolon when present;
                    // the closing paren goes before it: `({a} = obj);`.
                    let end = decl.span.end as usize;
                    let (insert_at, closing) =
                        if source.as_bytes().get(end.wrapping_sub(1)) == Some(&b';') {
                            (end - 1, ")")
                        } else {
                            (end, ");")
                        };
                    edits.push(Edit {
                        start: insert_at,
                        end: insert_at,
                        text: closing.into(),
                    });
                }
                for declarator in &decl.declarations {
                    collect_pattern_names(&declarator.id, &mut names);
                }
            }
            Statement::FunctionDeclaration(func) => {
                if let Some(id) = &func.id {
                    edits.push(Edit {
                        start: func.span.start as usize,
                        end: func.span.start as usize,
                        text: format!("{} = ", id.name),
                    });
                    names.push(id.name.to_string());
                }
            }
            Statement::ClassDeclaration(class) => {
                if let Some(id) = &class.id {
                    edits.push(Edit {
                        start: class.span.start as usize,
                        end: class.span.start as usize,
                        text: format!("{} = ", id.name),
                    });
                    names.push(id.name.to_string());
                }
            }
            Statement::ExpressionStatement(expr) if index == last_index => {
                capture_completion(expr, &mut edits);
            }
            _ => {}
        }
    }

    let mut rewritten = source.as_bytes().to_vec();
    edits.sort_by(|a, b| b.start.cmp(&a.start).then(b.end.cmp(&a.end)));
    for edit in edits {
        let replacement = edit.text.as_bytes();
        let tail: Vec<u8> = rewritten[edit.end..].to_vec();
        rewritten.truncate(edit.start);
        rewritten.extend_from_slice(replacement);
        rewritten.extend_from_slice(&tail);
    }
    TransformedTurn {
        source: String::from_utf8_lossy(&rewritten).into_owned(),
        names,
    }
}

fn capture_completion(expr: &ExpressionStatement<'_>, edits: &mut Vec<Edit>) {
    let span = expr.expression.span();
    edits.push(Edit {
        start: span.start as usize,
        end: span.start as usize,
        // The leading semicolon guards ASI hazards when the previous statement is a
        // function/class assignment with no terminator of its own.
        text: ";__pim_completion_cell = (".into(),
    });
    edits.push(Edit {
        start: span.end as usize,
        end: span.end as usize,
        text: ")".into(),
    });
}

/// The internal name the generated program uses for the current turn's completion value.
pub const COMPLETION_CELL: &str = "__pim_completion_cell";
/// The internal name the generated program uses for the latest turn's result.
pub const COMPLETION_VAR: &str = "__pim_completion";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_declaration_keywords() {
        let t = transform_turn("let x = 41; const y = 2; var z = 3;", false);
        assert_eq!(t.source, "x = 41; y = 2; z = 3;");
        assert_eq!(t.names, ["x", "y", "z"]);
    }

    #[test]
    fn function_and_class_become_assignments() {
        let t = transform_turn("function inc() { return 1; }\nclass Point {}", false);
        assert_eq!(
            t.source,
            "inc = function inc() { return 1; }\nPoint = class Point {}"
        );
        assert_eq!(t.names, ["inc", "Point"]);
    }

    #[test]
    fn destructuring_is_parenthesized() {
        let t = transform_turn("let { a, b: c } = obj;", false);
        assert_eq!(t.source, "({ a, b: c } = obj);");
        assert_eq!(t.names, ["a", "c"]);
    }

    #[test]
    fn trailing_expression_captures_completion() {
        let t = transform_turn("x + 1", false);
        assert_eq!(t.source, ";__pim_completion_cell = (x + 1)");
    }

    #[test]
    fn inner_declarations_are_untouched() {
        let t = transform_turn("for (let i = 0; i < 3; i++) { let q = i; }", false);
        assert_eq!(t.source, "for (let i = 0; i < 3; i++) { let q = i; }");
        assert!(t.names.is_empty());
    }

    #[test]
    fn typescript_annotations_parse() {
        let t = transform_turn("const n: number = 3; n * 2;", true);
        assert!(t.source.contains("n = 3"), "{}", t.source);
        assert_eq!(t.names, ["n"]);
    }

    #[test]
    fn unparseable_source_passes_through() {
        let t = transform_turn("let = ;", false);
        assert_eq!(t.source, "let = ;");
        assert!(t.names.is_empty());
    }
}
