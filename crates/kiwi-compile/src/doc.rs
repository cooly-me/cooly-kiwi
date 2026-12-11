//! A compiled document and its bytes, the unit of the compile cache.
//!
//! ```text
//! magic     8 bytes  "KIWIDOC\0"
//! revision  string   the compile revision it was compiled under
//! body      the document's fields in declaration order (see `encode`)
//! ```

use kiwi_core::codec::{Reader, Writer};
use kiwi_core::ids::{decode_chain, encode_chain};
use kiwi_core::model::{AccessDecl, GlossaryDef, Meta, SymEdge, Tokens};
use kiwi_core::{KiwiError, segment::NO_ATOM};

use crate::error::Result;

const MAGIC: [u8; 8] = *b"KIWIDOC\0";

/// Where one section lies in its source and the access chain it carries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SectionSpan {
    /// Byte offset of its heading (or of the body, for a root without a heading).
    pub start: u32,
    /// Byte offset where it ends.
    pub end: u32,
    /// Access chain.
    pub chain: Vec<AccessDecl>,
}

/// One atom of a compiled document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledAtom {
    /// Atom id.
    pub id: String,
    /// Anchor (empty for the root).
    pub anchor: String,
    /// Parent index within the document.
    pub parent: Option<u32>,
    /// Depth (0 for the root).
    pub depth: u8,
    /// BLAKE3 of the content and access chain.
    pub hash: [u8; 32],
    /// Heading text.
    pub title: String,
    /// L0 breadcrumb.
    pub l0: String,
    /// L1 abstract.
    pub l1: String,
    /// Token counts.
    pub tokens: Tokens,
    /// Access chain.
    pub chain: Vec<AccessDecl>,
    /// Ids of sections merged into this atom.
    pub aliases: Vec<String>,
    /// Heading line.
    pub line: u32,
    /// L2 Markdown.
    pub body: String,
    /// Plain text of the body, for indexing.
    pub plain: String,
}

/// A compiled document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledDoc {
    /// The compile revision it was compiled under.
    pub revision: String,
    /// Path without `.md`.
    pub path: String,
    /// BLAKE3 of the file bytes.
    pub file_hash: [u8; 32],
    /// Frontmatter id.
    pub doc_id: Option<String>,
    /// Title.
    pub title: String,
    /// Metadata.
    pub meta: Meta,
    /// Whether the frontmatter declares `access:` (a record corpus refuses it).
    pub declares_access: bool,
    /// Atoms in document order; the first is the root.
    pub atoms: Vec<CompiledAtom>,
    /// Outgoing edges, symbolic, sorted and deduplicated.
    pub edges: Vec<SymEdge>,
    /// Glossary definitions, in atom order.
    pub glossary: Vec<GlossaryDef>,
    /// Every section as written, in source order, so the document can be cut to what
    /// one reader may see without parsing it again.
    pub sections: Vec<SectionSpan>,
}

impl CompiledDoc {
    /// The document's bytes.
    pub fn encode(&self) -> Vec<u8> {
        let mut w = Writer::new();
        w.raw(&MAGIC);
        w.str(&self.revision);
        w.str(&self.path);
        w.raw(&self.file_hash);
        w.opt_str(self.doc_id.as_deref());
        w.str(&self.title);
        self.meta.encode(&mut w);
        w.bool(self.declares_access);
        w.varint(self.atoms.len() as u64);
        for atom in &self.atoms {
            w.str(&atom.id);
            w.str(&atom.anchor);
            w.u32(atom.parent.unwrap_or(NO_ATOM));
            w.u8(atom.depth);
            w.raw(&atom.hash);
            w.str(&atom.title);
            w.str(&atom.l0);
            w.str(&atom.l1);
            atom.tokens.encode(&mut w);
            encode_chain(&mut w, &atom.chain);
            w.strs(&atom.aliases);
            w.u32(atom.line);
            w.str(&atom.body);
            w.str(&atom.plain);
        }
        w.varint(self.edges.len() as u64);
        for edge in &self.edges {
            edge.encode(&mut w);
        }
        w.varint(self.glossary.len() as u64);
        for def in &self.glossary {
            def.encode(&mut w);
        }
        w.varint(self.sections.len() as u64);
        for section in &self.sections {
            w.u32(section.start);
            w.u32(section.end);
            encode_chain(&mut w, &section.chain);
        }
        w.into_bytes()
    }

    /// Reads a document written by [`CompiledDoc::encode`].
    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let mut r = Reader::new(bytes);
        let magic: [u8; 8] = r.array()?;
        if magic != MAGIC {
            return Err(KiwiError::Format("not a compiled document".into()).into());
        }
        let revision = r.string()?;
        let path = r.string()?;
        let file_hash = r.array()?;
        let doc_id = r.opt_string()?;
        let title = r.string()?;
        let meta = Meta::decode(&mut r)?;
        let declares_access = r.bool()?;
        let count = r.count()?;
        let mut atoms = Vec::with_capacity(count);
        for index in 0..count {
            let id = r.string()?;
            let anchor = r.string()?;
            let parent = match r.u32()? {
                NO_ATOM => None,
                parent if (parent as usize) < index => Some(parent),
                _ => return Err(KiwiError::Corrupt(format!("atom {id} has a parent after it")).into()),
            };
            atoms.push(CompiledAtom {
                id,
                anchor,
                parent,
                depth: r.u8()?,
                hash: r.array()?,
                title: r.string()?,
                l0: r.string()?,
                l1: r.string()?,
                tokens: Tokens::decode(&mut r)?,
                chain: decode_chain(&mut r)?,
                aliases: r.strings()?,
                line: r.u32()?,
                body: r.string()?,
                plain: r.string()?,
            });
        }
        if atoms.is_empty() {
            return Err(KiwiError::Corrupt(format!("{path} has no atoms")).into());
        }
        let count = r.count()?;
        let mut edges = Vec::with_capacity(count);
        for _ in 0..count {
            let edge = SymEdge::decode(&mut r)?;
            if edge.from as usize >= atoms.len() {
                return Err(KiwiError::Corrupt(format!("{path}: an edge leaves a missing atom")).into());
            }
            edges.push(edge);
        }
        let count = r.count()?;
        let mut glossary = Vec::with_capacity(count);
        for _ in 0..count {
            let def = GlossaryDef::decode(&mut r)?;
            if def.atom as usize >= atoms.len() {
                return Err(KiwiError::Corrupt(format!("{path}: a term names a missing atom")).into());
            }
            glossary.push(def);
        }
        let count = r.count()?;
        let mut sections = Vec::with_capacity(count);
        for _ in 0..count {
            sections.push(SectionSpan {
                start: r.u32()?,
                end: r.u32()?,
                chain: decode_chain(&mut r)?,
            });
        }
        r.finish("compiled document")?;
        Ok(Self {
            revision,
            path,
            file_hash,
            doc_id,
            title,
            meta,
            declares_access,
            atoms,
            edges,
            glossary,
            sections,
        })
    }
}
