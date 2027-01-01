// Scores auto_label against known boxes: cargo run --release -p el-core --example auto_label_trial -- <folder with truth.csv> [part of a group name]...
// Every subfolder is one group; its first EXAMPLES (1) images are the person's examples. CROSS=1 labels every group from
// the examples of the next one: nothing may pass then.
use el_core::auto_label::{label_folder, AtBorder, FolderExample, Rect};
use rayon::prelude::*;
use std::collections::BTreeMap;
use std::path::Path;

fn iou(a: &Rect, b: &Rect) -> f32 {
    let (w, h) = (a.x1.min(b.x1) - a.x0.max(b.x0), a.y1.min(b.y1) - a.y0.max(b.y0));
    if w <= 0.0 || h <= 0.0 {
        return 0.0;
    }
    w * h / ((a.x1 - a.x0) * (a.y1 - a.y0) + (b.x1 - b.x0) * (b.y1 - b.y0) - w * h)
}

#[derive(Default)]
struct Sum {
    images: usize,
    passed: usize,
    wrong_passed: usize,
    objects: usize,
    missed: usize,
    class: usize,
    extra: usize,
    border: [usize; 3],
    off: Vec<f32>,
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let examples: usize = std::env::var("EXAMPLES").map_or(1, |value| value.parse().unwrap());
    let cross = std::env::var("CROSS").is_ok();
    let root = Path::new(&args[0]);
    let mut names: Vec<String> = Vec::new();
    let mut groups: BTreeMap<String, BTreeMap<String, Vec<(usize, Rect)>>> = BTreeMap::new();
    for line in std::fs::read_to_string(root.join("truth.csv")).unwrap().lines().skip(1) {
        let cell: Vec<&str> = line.split(',').collect();
        if args.len() > 1 && !args[1..].iter().any(|part| cell[0].contains(part.as_str())) {
            continue;
        }
        let class = names.iter().position(|name| name == cell[4]).unwrap_or_else(|| {
            names.push(cell[4].to_string());
            names.len() - 1
        });
        let at = |i: usize| cell[i].parse::<f32>().unwrap();
        groups
            .entry(cell[0].to_string())
            .or_default()
            .entry(cell[3].to_string())
            .or_default()
            .push((class, Rect { x0: at(5), y0: at(6), x1: at(7), y1: at(8) }));
    }
    let started = std::time::Instant::now();
    let list: Vec<_> = groups.iter().collect();
    let results: Vec<_> = (0..list.len())
        .into_par_iter()
        .map(|index| {
            let (from, source) = if cross { list[(index + 1) % list.len()] } else { list[index] };
            let shown: Vec<FolderExample> =
                source.iter().take(examples).map(|(file, boxes)| FolderExample { path: root.join(from).join(file), boxes: boxes.clone() }).collect();
            let paths: Vec<_> = list[index].1.iter().skip(examples).map(|(file, _)| root.join(list[index].0).join(file)).collect();
            label_folder(&shown, &paths, || false, || {}).unwrap()
        })
        .collect();
    let seconds = started.elapsed().as_secs_f32();
    let mut styles: BTreeMap<&str, Sum> = BTreeMap::new();
    for ((group, files), result) in list.iter().zip(&results) {
        let rest: Vec<_> = files.iter().skip(examples).collect();
        let sum = styles.entry(group.split('_').next().unwrap()).or_default();
        for ((file, truth), image) in rest.iter().zip(&result.images) {
            let image = image.as_ref().unwrap();
            let (w, h, found) = (image.width as f32, image.height as f32, &image.found);
            let whole = |r: &Rect| r.x0 >= 2.0 && r.y0 >= 2.0 && r.x1 <= w - 2.0 && r.y1 <= h - 2.0;
            let mut used = vec![false; found.boxes.len()];
            let (mut missed, mut class, mut off, mut border) = (0, 0, 0.0f32, [0usize; 3]); // at the border: taken, missed, extra
            for (known, rect) in truth.iter() {
                let best = (0..used.len()).max_by(|&a, &b| iou(&found.boxes[a].rect, rect).total_cmp(&iou(&found.boxes[b].rect, rect)));
                let hit = best.filter(|&i| iou(&found.boxes[i].rect, rect) >= if whole(rect) { 0.4 } else { 0.2 });
                hit.into_iter().for_each(|i| used[i] = true);
                if !whole(rect) {
                    border[usize::from(hit.is_none())] += 1;
                    continue;
                }
                sum.objects += 1;
                let Some(i) = hit else {
                    missed += 1;
                    continue;
                };
                let r = &found.boxes[i].rect;
                class += usize::from(found.boxes[i].class != *known);
                let worst = [r.x0 - rect.x0, r.y0 - rect.y0, r.x1 - rect.x1, r.y1 - rect.y1].iter().fold(0.0f32, |a, d| a.max(d.abs()));
                sum.off.push(worst);
                off = off.max(worst);
            }
            let near = |r: &Rect| r.x0 < 10.0 || r.y0 < 10.0 || r.x1 > w - 10.0 || r.y1 > h - 10.0;
            let extras: Vec<_> = used.iter().zip(&found.boxes).filter(|(used, _)| !**used).map(|(_, place)| place).collect();
            border[2] = extras.iter().filter(|place| near(&place.rect)).count();
            let extra = extras.len() - border[2];
            let unclear = found.class_unclear.iter().filter(|unclear| **unclear).count();
            let unboxed = found.unboxed.len();
            let border_cut = found.boxes.iter().any(|place| place.cut) && result.at_border == AtBorder::NotShown;
            let passed = !border_cut && found.clear && unclear == 0 && unboxed == 0 && found.absent.is_empty() && !found.few;
            let wrong = missed + class + extra + border[1] > 0;
            sum.images += 1;
            sum.passed += usize::from(passed);
            sum.wrong_passed += usize::from(passed && wrong);
            sum.missed += missed;
            sum.class += class;
            sum.extra += extra;
            (0..3).for_each(|i| sum.border[i] += border[i]);
            if wrong || !passed {
                println!("  {} {group}/{file} missed {missed} class {class} extra {extra} border {border:?} worst edge {off:.1} | clear {} unclear class {unclear} unboxed {unboxed} absent {} few {}", if passed { "PASSED WRONG" } else { "asked" }, found.clear, found.absent.len(), found.few);
            }
        }
    }
    let mut images = 0;
    for (style, mut sum) in styles {
        images += sum.images;
        sum.off.sort_by(f32::total_cmp);
        let at = |share: f32| sum.off.get((sum.off.len() as f32 * share) as usize).copied().unwrap_or(0.0);
        println!("{style:13} passed {:3}/{:3} of these wrong {} | objects {:5} missed {:3} class {:3} extra {:3} border {:?} | worst edge of a box: median {:.1} 95% {:.1} 99% {:.1} px", sum.passed, sum.images, sum.wrong_passed, sum.objects, sum.missed, sum.class, sum.extra, sum.border, at(0.5), at(0.95), at(0.99));
    }
    println!("{images} images, {seconds:.1} s, {:.3} s each", seconds / images as f32);
}
