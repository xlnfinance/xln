use std::sync::Arc;

use crate::persistent::{
    PersistentChildRecord, PersistentNodeChanges, PersistentNodeRecord, PersistentNodeRef,
    PersistentRadixMap,
};
use crate::persistent_node::{Node, NodeRef, edge_hash, node_hash, node_kind, node_path};

fn record<V: Clone>(node: &NodeRef<V>) -> PersistentNodeRecord<V> {
    match &**node {
        Node::Leaf {
            key, path, value, ..
        } => PersistentNodeRecord::Leaf {
            path: path.clone(),
            key: key.clone(),
            value: value.clone(),
        },
        Node::Branch { path, children, .. } => PersistentNodeRecord::Branch {
            path: path.clone(),
            children: children
                .iter()
                .enumerate()
                .filter_map(|(slot, child)| {
                    child.as_ref().map(|child| PersistentChildRecord {
                        slot: slot as u8,
                        kind: node_kind(child),
                        path: node_path(child).to_vec(),
                        edge_hash: edge_hash(path, child),
                    })
                })
                .collect(),
        },
    }
}

fn node_ref<V>(node: &NodeRef<V>) -> PersistentNodeRef {
    match &**node {
        Node::Branch { path, .. } => PersistentNodeRef::Branch { path: path.clone() },
        Node::Leaf { path, key, .. } => PersistentNodeRef::Leaf {
            path: path.clone(),
            key: key.clone(),
        },
    }
}

fn collect_records<V: Clone>(node: Option<&NodeRef<V>>, output: &mut Vec<PersistentNodeRecord<V>>) {
    let Some(node) = node else { return };
    output.push(record(node));
    if let Node::Branch { children, .. } = &**node {
        for child in children.iter().flatten() {
            collect_records(Some(child), output);
        }
    }
}

fn collect_del_subtree<V>(node: &NodeRef<V>, output: &mut Vec<PersistentNodeRef>) {
    output.push(node_ref(node));
    if let Node::Branch { children, .. } = &**node {
        for child in children.iter().flatten() {
            collect_del_subtree(child, output);
        }
    }
}

fn diff_subtrees<V: Clone>(
    next: Option<&NodeRef<V>>,
    prev: Option<&NodeRef<V>>,
    puts: &mut Vec<PersistentNodeRecord<V>>,
    dels: &mut Vec<PersistentNodeRef>,
) {
    let (Some(next_node), Some(prev_node)) = (next, prev) else {
        if let Some(next_node) = next {
            collect_records(Some(next_node), puts);
        } else if let Some(prev_node) = prev {
            collect_del_subtree(prev_node, dels);
        }
        return;
    };
    if Arc::ptr_eq(next_node, prev_node) {
        return;
    }
    let next_path = node_path(next_node);
    let prev_path = node_path(prev_node);
    if node_kind(next_node) == node_kind(prev_node) && next_path == prev_path {
        if node_hash(next_node) == node_hash(prev_node) {
            return;
        }
        puts.push(record(next_node));
        if let (
            Node::Branch {
                children: next_children,
                ..
            },
            Node::Branch {
                children: prev_children,
                ..
            },
        ) = (&**next_node, &**prev_node)
        {
            for slot in 0..16 {
                diff_subtrees(
                    next_children[slot].as_ref(),
                    prev_children[slot].as_ref(),
                    puts,
                    dels,
                );
            }
        }
        return;
    }
    if let Node::Branch {
        path: next_branch_path,
        children: next_children,
        ..
    } = &**next_node
        && prev_path.starts_with(next_branch_path)
        && prev_path.len() > next_branch_path.len()
    {
        let target_slot = prev_path[next_branch_path.len()] as usize;
        puts.push(record(next_node));
        for (slot, child) in next_children.iter().enumerate() {
            if slot == target_slot {
                diff_subtrees(child.as_ref(), Some(prev_node), puts, dels);
            } else {
                collect_records(child.as_ref(), puts);
            }
        }
        return;
    }
    if let Node::Branch {
        path: prev_branch_path,
        children: prev_children,
        ..
    } = &**prev_node
        && next_path.starts_with(prev_branch_path)
        && next_path.len() > prev_branch_path.len()
    {
        let target_slot = next_path[prev_branch_path.len()] as usize;
        dels.push(node_ref(prev_node));
        for (slot, child) in prev_children.iter().enumerate() {
            if slot == target_slot {
                diff_subtrees(Some(next_node), child.as_ref(), puts, dels);
            } else if let Some(child) = child.as_ref() {
                collect_del_subtree(child, dels);
            }
        }
        return;
    }
    collect_del_subtree(prev_node, dels);
    collect_records(Some(next_node), puts);
}

fn record_order<V>(record: &PersistentNodeRecord<V>) -> (&[u8], u8) {
    match record {
        PersistentNodeRecord::Branch { path, .. } => (path, 0),
        PersistentNodeRecord::Leaf { path, .. } => (path, 1),
    }
}

fn ref_order(record: &PersistentNodeRef) -> (&[u8], u8) {
    match record {
        PersistentNodeRef::Branch { path } => (path, 0),
        PersistentNodeRef::Leaf { path, .. } => (path, 1),
    }
}

impl<V: Clone> PersistentRadixMap<V> {
    pub fn node_records(&self) -> Vec<PersistentNodeRecord<V>> {
        self.root_hash();
        let mut records = Vec::new();
        collect_records(self.root.as_ref(), &mut records);
        records
    }

    pub fn node_changes_since(&self, previous: &Self) -> PersistentNodeChanges<V> {
        self.root_hash();
        previous.root_hash();
        let mut puts = Vec::new();
        let mut dels = Vec::new();
        diff_subtrees(
            self.root.as_ref(),
            previous.root.as_ref(),
            &mut puts,
            &mut dels,
        );
        puts.sort_unstable_by(|left, right| record_order(left).cmp(&record_order(right)));
        dels.sort_unstable_by(|left, right| ref_order(left).cmp(&ref_order(right)));
        PersistentNodeChanges { puts, dels }
    }
}
