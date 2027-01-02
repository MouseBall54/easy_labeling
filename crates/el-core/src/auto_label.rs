//! auto_label_folder's search: what the boxes of the person's example images look like, and where the same objects
//! lie on another image. Each shape is one picture averaged over all its example boxes, so the noise and the grain of
//! a single object do not count. Every place is fitted in position and size for every class, which gives the box and
//! the class at once. The sure objects of an image then give new pictures (this sample's own size and contrast) and
//! the search runs again with those.

use crate::refine_folder::decode_gray;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Cells along each side of a shape's picture.
const GRID: usize = 24;
/// Cells of a side that lie around one edge; the few left show the middle.
const EDGE_CELLS: usize = 10;
/// How far from an edge those cells reach, in pixels.
const EDGE_REACH: f32 = 14.0;
/// Sides up to this many pixels are sampled evenly: closer cells at the edges would not show more there.
const EVEN_SIDE: f32 = 110.0;
/// What an evenly sampled side shows of the surroundings at each end: part of the side, and least pixels. A thin
/// object and the slit between two of them look alike without it.
const AROUND: f32 = 0.16;
const AROUND_PIXELS: f32 = 6.0;
/// Least cells of a shape's smaller side in the first, coarse search.
const COARSE: f32 = 8.0;
/// Coarse matches below this are not looked at.
const COARSE_FLOOR: f32 = 0.5;
/// A place no class fits at least this well is background.
const ROUGH_FLOOR: f32 = 0.45;
/// What the part of a place outside the image costs: a small visible part is easy to match by chance.
const HIDDEN_COST: f32 = 0.15;
/// A box this close to the image border touches it.
const TOUCHING: f32 = 1.0;
/// Sizes the first search tries (width, height).
const SIZES: [(f32, f32); 7] = [(1.0, 1.0), (0.85, 0.85), (1.17, 1.17), (0.85, 1.1), (1.1, 0.85), (1.0, 1.17), (1.17, 1.0)];
/// An object may differ this much from its shape's usual size.
const SIZE_RANGE: f32 = 1.4;
/// What an unusual size costs: squared log ratio times this.
const SIZE_COST: f32 = 0.5;
/// Boxes that share more of the smaller one than this lie on one object.
pub const SAME_PLACE: f32 = 0.25;
/// Objects of a shape an image needs to give its own picture of it.
const OWN_OBJECTS: usize = 3;
/// Example boxes whose width and height each lie within this ratio are one shape.
const SHAPE_RATIO: f32 = 1.3;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x0: f32,
    pub y0: f32,
    pub x1: f32,
    pub y1: f32,
}

impl Rect {
    fn w(&self) -> f32 {
        self.x1 - self.x0
    }
    fn h(&self) -> f32 {
        self.y1 - self.y0
    }
    fn inside(&self, image: &Image, margin: f32) -> bool {
        self.x0 >= margin && self.y0 >= margin && self.x1 <= image.width as f32 - margin && self.y1 <= image.height as f32 - margin
    }
    /// Shared part of the smaller box.
    pub fn share(&self, other: &Rect) -> f32 {
        let w = self.x1.min(other.x1) - self.x0.max(other.x0);
        let h = self.y1.min(other.y1) - self.y0.max(other.y0);
        if w <= 0.0 || h <= 0.0 {
            return 0.0;
        }
        w * h / (self.w() * self.h()).min(other.w() * other.h()).max(1e-6)
    }
}

type Picture = [f32; GRID * GRID];

/// How a side is sampled. Evenly, with this part of the side around the box; or close together around both edges, so
/// that an edge a pixel off shows on a long side too and keeps its width when the box grows.
#[derive(Clone, Copy)]
enum Sampling {
    Even(f32),
    Edges,
}

fn even(side: f32) -> Sampling {
    Sampling::Even((AROUND_PIXELS / side).clamp(AROUND, 0.5))
}

/// Where the cells of a box's side lie.
fn along(from: f32, to: f32, sampling: Sampling) -> [f32; GRID] {
    let side = to - from;
    let middle = GRID - 2 * EDGE_CELLS;
    let step = 2.0 * EDGE_REACH / EDGE_CELLS as f32;
    std::array::from_fn(|i| {
        let at = if let Sampling::Even(around) = sampling {
            from - side * around + side * (1.0 + 2.0 * around) * (i as f32 + 0.5) / GRID as f32
        } else if i < EDGE_CELLS {
            from - EDGE_REACH + step * (i as f32 + 0.5)
        } else if i < EDGE_CELLS + middle {
            from + EDGE_REACH + (side - 2.0 * EDGE_REACH) * ((i - EDGE_CELLS) as f32 + 0.5) / middle as f32
        } else {
            to - EDGE_REACH + step * ((i - EDGE_CELLS - middle) as f32 + 0.5)
        };
        at - 0.5
    })
}

/// A gray image, lightly smoothed.
pub struct Image {
    pub width: usize,
    pub height: usize,
    data: Vec<f32>,
}

impl Image {
    pub fn new(gray: &[u8], width: usize, height: usize) -> Self {
        let at = |x: isize, limit: usize| x.clamp(0, limit as isize - 1) as usize;
        let kernel = [1.0f32 / 16.0, 4.0 / 16.0, 6.0 / 16.0, 4.0 / 16.0, 1.0 / 16.0];
        let mut rows = vec![0.0f32; width * height];
        for y in 0..height {
            for x in 0..width {
                rows[y * width + x] = (0..5).map(|k| kernel[k] * f32::from(gray[y * width + at(x as isize + k as isize - 2, width)])).sum();
            }
        }
        let mut data = vec![0.0f32; width * height];
        for y in 0..height {
            for (k, weight) in kernel.iter().enumerate() {
                let from = at(y as isize + k as isize - 2, height) * width;
                for x in 0..width {
                    data[y * width + x] += weight * rows[from + x];
                }
            }
        }
        Image { width, height, data }
    }

    fn patch(&self, rect: &Rect, sampling: (Sampling, Sampling)) -> Option<Picture> {
        self.sampled(along(rect.x0, rect.x1, sampling.0), along(rect.y0, rect.y1, sampling.1))
    }

    /// The image at these columns and rows, mean 0 and length 1; None for a flat patch.
    fn sampled(&self, xs: [f32; GRID], ys: [f32; GRID]) -> Option<Picture> {
        let mut columns = [(0usize, 0usize, 0.0f32); GRID];
        for (column, x) in columns.iter_mut().zip(xs) {
            let x = x.clamp(0.0, self.width as f32 - 1.0);
            let whole = x as usize;
            *column = (whole, (whole + 1).min(self.width - 1), x - whole as f32);
        }
        let mut out = [0.0f32; GRID * GRID];
        let mut sum = 0.0;
        for (row, y) in out.as_chunks_mut::<GRID>().0.iter_mut().zip(ys) {
            let y = y.clamp(0.0, self.height as f32 - 1.0);
            let whole = y as usize;
            let part = y - whole as f32;
            let upper = &self.data[whole * self.width..][..self.width];
            let lower = &self.data[(whole + 1).min(self.height - 1) * self.width..][..self.width];
            for (value, &(a, b, t)) in row.iter_mut().zip(&columns) {
                let (u, l) = (upper[a] + (upper[b] - upper[a]) * t, lower[a] + (lower[b] - lower[a]) * t);
                *value = u + (l - u) * part;
                sum += *value;
            }
        }
        normalized(&mut out, sum / (GRID * GRID) as f32).then_some(out)
    }

    /// Mean of every `fx` x `fy` block.
    fn shrunk(&self, fx: usize, fy: usize) -> Image {
        let (width, height) = ((self.width / fx).max(1), (self.height / fy).max(1));
        let mut data = vec![0.0f32; width * height];
        for y in 0..height {
            for line in 0..fy {
                let source = &self.data[((y * fy + line).min(self.height - 1)) * self.width..][..self.width];
                for x in 0..width {
                    data[y * width + x] += source[x * fx..((x + 1) * fx).min(self.width)].iter().sum::<f32>();
                }
            }
        }
        let scale = 1.0 / (fx * fy) as f32;
        data.iter_mut().for_each(|value| *value *= scale);
        Image { width, height, data }
    }
}

fn normalized(values: &mut [f32], mean: f32) -> bool {
    let mut length = 0.0;
    for value in values.iter_mut() {
        *value -= mean;
        length += *value * *value;
    }
    let scale = 1.0 / length.sqrt().max(1e-9);
    values.iter_mut().for_each(|value| *value *= scale);
    length > 1e-3
}

/// Dot product in eight lanes, which the compiler turns into vector instructions.
#[inline]
fn dot(a: &[f32], b: &[f32]) -> f32 {
    let mut lanes = [0.0f32; 8];
    let ((a8, a_rest), (b8, b_rest)) = (a.as_chunks::<8>(), b.as_chunks::<8>());
    let rest: f32 = a_rest.iter().zip(b_rest).map(|(x, y)| x * y).sum();
    for (x, y) in a8.iter().zip(b8) {
        for k in 0..8 {
            lanes[k] += x[k] * y[k];
        }
    }
    lanes.iter().sum::<f32>() + rest
}

/// What the objects of one class and size look like.
#[derive(Clone)]
pub struct Shape {
    pub class: usize,
    pub width: f32,
    pub height: f32,
    /// Example boxes it is made of.
    pub boxes: usize,
    sampling: (Sampling, Sampling),
    around: (f32, f32),
    picture: Picture,
    overview: Picture,
}

fn median(mut values: Vec<f32>) -> f32 {
    values.sort_by(f32::total_cmp);
    values[values.len() / 2]
}

fn average(pictures: impl Iterator<Item = Picture>) -> Option<Picture> {
    let mut sum = [0.0f32; GRID * GRID];
    for picture in pictures {
        sum.iter_mut().zip(&picture).for_each(|(sum, value)| *sum += value);
    }
    normalized(&mut sum, 0.0).then_some(sum)
}

fn shape_of(class: usize, members: &[(&Image, Rect)]) -> Option<Shape> {
    let width = median(members.iter().map(|(_, rect)| rect.w()).collect());
    let height = median(members.iter().map(|(_, rect)| rect.h()).collect());
    let overview = (even(width), even(height));
    let (Sampling::Even(around_x), Sampling::Even(around_y)) = overview else { return None };
    let sampling = (if width > EVEN_SIDE { Sampling::Edges } else { overview.0 }, if height > EVEN_SIDE { Sampling::Edges } else { overview.1 });
    Some(Shape {
        class,
        width,
        height,
        boxes: members.len(),
        sampling,
        around: (around_x, around_y),
        picture: average(members.iter().filter_map(|(image, rect)| image.patch(rect, sampling)))?,
        overview: average(members.iter().filter_map(|(image, rect)| image.patch(rect, overview)))?,
    })
}

/// An image the person checked: its boxes with their class.
pub struct Example<'a> {
    pub image: &'a Image,
    pub boxes: &'a [(usize, Rect)],
}

/// One shape per class and size. Boxes at the image border may be cut off and are not used.
pub fn learn(examples: &[Example]) -> Vec<Shape> {
    let mut groups: Vec<(usize, Vec<(&Image, Rect)>)> = Vec::new();
    let near = |a: f32, b: f32| (a / b).ln().abs() <= SHAPE_RATIO.ln();
    for example in examples {
        for &(class, rect) in example.boxes {
            if !rect.inside(example.image, 2.0) || rect.w() < 3.0 || rect.h() < 3.0 {
                continue;
            }
            match groups.iter_mut().find(|(other, members)| *other == class && near(members[0].1.w(), rect.w()) && near(members[0].1.h(), rect.h())) {
                Some((_, members)) => members.push((example.image, rect)),
                None => groups.push((class, vec![(example.image, rect)])),
            }
        }
    }
    groups.iter().filter_map(|(class, members)| shape_of(*class, members)).collect()
}

/// An object found: how well it fits its shape, and how much better than every other class.
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub class: usize,
    pub rect: Rect,
    /// The image border cuts it: only a part was compared, so its score says less.
    pub cut: bool,
    pub score: f32,
    pub class_margin: f32,
}

fn cost(shape: &Shape, rect: &Rect) -> f32 {
    let (w, h) = ((rect.w() / shape.width).ln(), (rect.h() / shape.height).ln());
    SIZE_COST * (w * w + h * h)
}

/// Least part of each side that must lie on the image.
const VISIBLE: f32 = 0.4;

/// How well the box fits the shape, -1 to 1. Of a box that reaches over the image border only the visible cells count.
fn likeness(image: &Image, sampling: (Sampling, Sampling), picture: &Picture, rect: &Rect) -> f32 {
    let (width, height) = (image.width as f32, image.height as f32);
    if rect.inside(image, 0.0) {
        return image.patch(rect, sampling).map_or(-1.0, |patch| dot(&patch, picture));
    }
    let seen = |from: f32, to: f32, limit: f32| (to.min(limit) - from.max(0.0)) / (to - from);
    if seen(rect.x0, rect.x1, width) < VISIBLE || seen(rect.y0, rect.y1, height) < VISIBLE {
        return -1.0;
    }
    let (xs, ys) = (along(rect.x0, rect.x1, sampling.0), along(rect.y0, rect.y1, sampling.1));
    let Some(patch) = image.sampled(xs, ys) else { return -1.0 };
    let on = |at: f32, limit: f32| at >= 0.0 && at <= limit - 1.0;
    let cells: Vec<usize> = (0..GRID * GRID).filter(|i| on(xs[i % GRID], width) && on(ys[i / GRID], height)).collect();
    let pick = |from: &Picture| -> Vec<f32> {
        let mut part: Vec<f32> = cells.iter().map(|&i| from[i]).collect();
        let mean = part.iter().sum::<f32>() / part.len().max(1) as f32;
        normalized(&mut part, mean);
        part
    };
    dot(&pick(&patch), &pick(picture))
}

/// Moves and resizes the box until the shape fits best. Roughly: steps from an eighth down to a twentieth of each side,
/// which finds the end of a long line too. Exactly: from there down to a quarter of a pixel, by the edges of long sides.
fn fit(image: &Image, shape: &Shape, start: Rect, exact: bool) -> (f32, Rect) {
    let (sampling, picture) =
        if exact { (shape.sampling, &shape.picture) } else { ((Sampling::Even(shape.around.0), Sampling::Even(shape.around.1)), &shape.overview) };
    let first = |side: f32| if exact { (side / 40.0).clamp(1.0, 4.0) } else { (side / 8.0).max(1.0) };
    let rounds = if exact { 5 } else { 3 };
    let (mut step_x, mut step_y) = (first(shape.width), first(shape.height));
    let allowed = |rect: &Rect| {
        let (w, h) = (rect.w() / shape.width, rect.h() / shape.height);
        w <= SIZE_RANGE && h <= SIZE_RANGE && w >= 1.0 / SIZE_RANGE && h >= 1.0 / SIZE_RANGE
    };
    let value = |rect: &Rect| likeness(image, sampling, picture, rect) - cost(shape, rect);
    const MOVES: [[f32; 4]; 6] =
        [[1.0, 0.0, 1.0, 0.0], [0.0, 1.0, 0.0, 1.0], [1.0, 0.0, 0.0, 0.0], [0.0, 0.0, 1.0, 0.0], [0.0, 1.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0]];
    let mut best = start;
    let mut score = value(&best);
    for _ in 0..rounds {
        for _ in 0..4 {
            let mut moved = false;
            for [x0, y0, x1, y1] in MOVES {
                for sign in [1.0, -1.0] {
                    let (dx, dy) = (sign * step_x, sign * step_y);
                    let next = Rect { x0: best.x0 + dx * x0, y0: best.y0 + dy * y0, x1: best.x1 + dx * x1, y1: best.y1 + dy * y1 };
                    if !allowed(&next) {
                        continue;
                    }
                    let fits = value(&next);
                    if fits > score + 1e-4 {
                        (score, best, moved) = (fits, next, true);
                        break;
                    }
                }
            }
            if !moved {
                break;
            }
        }
        step_x = (step_x / 2.0).max(0.25);
        step_y = (step_y / 2.0).max(0.25);
    }
    (score, best)
}

/// Places where one shape may lie, from a small copy of the image.
fn sweep(image: &Image, shape: &Shape, sizes: &[(f32, f32)], out: &mut Vec<(f32, usize, Rect)>, index: usize) {
    let shrink = |side: f32| ((side / COARSE) as usize).max(1);
    let (fx, fy) = (shrink(shape.width), shrink(shape.height));
    let small = image.shrunk(fx, fy);
    let picture = Image { width: GRID, height: GRID, data: shape.overview.to_vec() };
    for &(size_x, size_y) in sizes {
        let (w, h) = (shape.width * size_x, shape.height * size_y);
        // The window holds the box only: its surroundings may lie outside the image.
        let (cw, ch) = (((w / fx as f32).round() as usize).max(2), ((h / fy as f32).round() as usize).max(2));
        if cw >= small.width || ch >= small.height {
            continue;
        }
        let edge = |around: f32| GRID as f32 * around / (1.0 + 2.0 * around);
        let (edge_x, edge_y) = (edge(shape.around.0), edge(shape.around.1));
        let (span_x, span_y) = ((GRID as f32 - 2.0 * edge_x) / cw as f32, (GRID as f32 - 2.0 * edge_y) / ch as f32);
        // One cell of the surroundings on each side: without it a filled object is a flat patch.
        let (tw, th) = (cw + 2, ch + 2);
        let mut template = vec![0.0f32; tw * th];
        for j in 0..th {
            for i in 0..tw {
                let (u0, v0) = (edge_x + (i as f32 - 1.0) * span_x, edge_y + (j as f32 - 1.0) * span_y);
                let (mut sum, mut count) = (0.0, 0.0);
                for v in (v0.max(0.0) as usize)..((v0 + span_y).ceil().min(GRID as f32) as usize) {
                    for u in (u0.max(0.0) as usize)..((u0 + span_x).ceil().min(GRID as f32) as usize) {
                        sum += picture.data[v * GRID + u];
                        count += 1.0;
                    }
                }
                template[j * tw + i] = if count > 0.0 { sum / count } else { 0.0 };
            }
        }
        let mean = template.iter().sum::<f32>() / template.len() as f32;
        if !normalized(&mut template, mean) {
            continue;
        }
        // Windows may reach half over the image border, for objects it cuts; the border pixels are repeated there.
        let (mx, my) = (cw / 2 + 1, ch / 2 + 1);
        let (pw, ph) = (small.width + 2 * mx, small.height + 2 * my);
        let mut padded = vec![0.0f32; pw * ph];
        for (y, line) in padded.chunks_exact_mut(pw).enumerate() {
            let source = &small.data[(y.saturating_sub(my)).min(small.height - 1) * small.width..][..small.width];
            line[..mx].fill(source[0]);
            line[mx..mx + small.width].copy_from_slice(source);
            line[mx + small.width..].fill(source[small.width - 1]);
        }
        let (nx, ny) = (pw - tw + 1, ph - th + 1);
        let mut map = vec![0.0f32; nx * ny];
        let count = (tw * th) as f32;
        for y in 0..ny {
            let row = &mut map[y * nx..][..nx];
            for (j, weights) in template.chunks_exact(tw).enumerate() {
                let source = &padded[(y + j) * pw..][..pw];
                for (i, &weight) in weights.iter().enumerate() {
                    row.iter_mut().zip(&source[i..]).for_each(|(sum, value)| *sum += weight * value);
                }
            }
        }
        let window = window_spread(&padded, pw, ph, tw, th);
        map.iter_mut().zip(&window).for_each(|(value, spread)| *value /= (spread * count).sqrt().max(1e-3));
        let (rx, ry) = ((cw / 2).max(1), (ch / 2).max(1));
        for y in 0..ny {
            for x in 0..nx {
                let value = map[y * nx + x];
                if value < COARSE_FLOOR {
                    continue;
                }
                let peak = (y.saturating_sub(ry)..(y + ry + 1).min(ny))
                    .all(|v| map[v * nx + x.saturating_sub(rx)..v * nx + (x + rx + 1).min(nx)].iter().all(|&other| other <= value));
                if peak {
                    let (x0, y0) = ((x as f32 + 1.0 - mx as f32) * fx as f32, (y as f32 + 1.0 - my as f32) * fy as f32);
                    out.push((value, index, Rect { x0, y0, x1: x0 + w, y1: y0 + h }));
                }
            }
        }
    }
}

/// Variance of every `tw` x `th` window.
fn window_spread(data: &[f32], width: usize, height: usize, tw: usize, th: usize) -> Vec<f32> {
    let line = width + 1;
    let mut sums = vec![(0.0f64, 0.0f64); line * (height + 1)];
    for y in 0..height {
        let (mut sum, mut square) = (0.0, 0.0);
        for x in 0..width {
            let value = f64::from(data[y * width + x]);
            sum += value;
            square += value * value;
            let above = sums[y * line + x + 1];
            sums[(y + 1) * line + x + 1] = (above.0 + sum, above.1 + square);
        }
    }
    let count = (tw * th) as f64;
    let mut out = Vec::with_capacity((width - tw + 1) * (height - th + 1));
    for y in 0..=height - th {
        for x in 0..=width - tw {
            let (a, b, c, d) = (sums[y * line + x], sums[y * line + x + tw], sums[(y + th) * line + x], sums[(y + th) * line + x + tw]);
            let (sum, square) = (d.0 - b.0 - c.0 + a.0, d.1 - b.1 - c.1 + a.1);
            out.push(((square - sum * sum / count) / count).max(0.0) as f32);
        }
    }
    out
}

/// One place per object, each with the class that fits best, best first. Nothing is dropped for a low score.
fn places(image: &Image, shapes: &[Shape], sizes: &[(f32, f32)], known: &[Place]) -> Vec<Place> {
    let mut candidates: Vec<(f32, usize, Rect)> = Vec::new();
    for (index, shape) in shapes.iter().enumerate() {
        sweep(image, shape, sizes, &mut candidates, index);
    }
    candidates.extend(known.iter().filter_map(|place| Some((1.0 + place.score, shapes.iter().position(|shape| shape.class == place.class)?, place.rect))));
    candidates.sort_by(|a, b| b.0.total_cmp(&a.0));
    let mut spots: Vec<Vec<(usize, Rect)>> = Vec::new();
    for (_, index, rect) in candidates {
        match spots.iter_mut().find(|spot| spot[0].1.share(&rect) > 0.35) {
            Some(spot) => {
                if spot.iter().filter(|(other, _)| *other == index).count() < 2 {
                    spot.push((index, rect));
                }
            }
            None => spots.push(vec![(index, rect)]),
        }
    }
    let mut found: Vec<Place> = Vec::with_capacity(spots.len());
    for spot in &spots {
        let lead = spot[0].1;
        let (cx, cy) = ((lead.x0 + lead.x1) / 2.0, (lead.y0 + lead.y1) / 2.0);
        // A rough fit of every class first; only the classes that may still win are fitted exactly.
        let rough: Vec<(f32, Rect, usize)> = shapes
            .iter()
            .enumerate()
            .filter_map(|(index, shape)| {
                let centred = Rect { x0: cx - shape.width / 2.0, y0: cy - shape.height / 2.0, x1: cx + shape.width / 2.0, y1: cy + shape.height / 2.0 };
                let mut starts: Vec<Rect> = spot.iter().filter(|(other, _)| *other == index).map(|(_, rect)| *rect).collect();
                if starts.len() < 2 {
                    starts.push(centred);
                }
                starts.into_iter().map(|start| fit(image, shape, start, false)).max_by(|a, b| a.0.total_cmp(&b.0)).map(|(score, rect)| (score, rect, index))
            })
            .collect();
        let top = rough.iter().map(|(score, ..)| *score).fold(0.0, f32::max);
        if top < ROUGH_FLOOR {
            continue;
        }
        let mut best: Option<Place> = None;
        let mut per_class: Vec<(usize, f32)> = Vec::new();
        for (score, rect, index) in rough {
            let shape = &shapes[index];
            let (score, rect) = if score >= top - 0.12 { fit(image, shape, rect, true) } else { (score, rect) };
            match per_class.iter_mut().find(|(class, _)| *class == shape.class) {
                Some((_, top)) => *top = top.max(score),
                None => per_class.push((shape.class, score)),
            }
            if best.is_none_or(|place| score > place.score) {
                best = Some(Place { class: shape.class, rect, cut: !rect.inside(image, TOUCHING), score, class_margin: 1.0 });
            }
        }
        if let Some(mut place) = best {
            let seen = Rect {
                x0: place.rect.x0.max(0.0),
                y0: place.rect.y0.max(0.0),
                x1: place.rect.x1.min(image.width as f32),
                y1: place.rect.y1.min(image.height as f32),
            };
            let hidden = 1.0 - seen.w() * seen.h() / (place.rect.w() * place.rect.h());
            let other = per_class.iter().filter(|(class, _)| *class != place.class).map(|(_, score)| *score).fold(0.0, f32::max);
            place.class_margin = place.score - other;
            place.score -= HIDDEN_COST * hidden;
            found.push(place);
        }
    }
    found.sort_by(|a, b| b.score.total_cmp(&a.score));
    let mut kept: Vec<Place> = Vec::with_capacity(found.len());
    for place in found {
        if !kept.iter().any(|other| other.rect.share(&place.rect) > SAME_PLACE) {
            kept.push(place);
        }
    }
    kept
}

/// Objects fit their shape at least this well, however noisy the image is.
const OBJECT_FLOOR: f32 = 0.6;

/// The widest gap in the scores of the places that lie whole on the image: (its middle, its width). Objects lie above
/// it, the background below.
pub fn gap(places: &[Place]) -> (f32, f32) {
    let scores: Vec<f32> = places.iter().filter(|place| !place.cut).map(|place| place.score).collect();
    let Some(&last) = scores.last() else { return (1.0, 1.0) };
    // Nothing but objects: the gap reaches down to where the search stopped.
    let end = (last >= 0.7).then_some(((last + ROUGH_FLOOR) / 2.0, last - ROUGH_FLOOR));
    let between = scores.windows(2).filter(|pair| pair[0] >= OBJECT_FLOOR).map(|pair| ((pair[0] + pair[1]) / 2.0, pair[0] - pair[1]));
    between.chain(end).max_by(|a, b| a.1.total_cmp(&b.1)).unwrap_or((1.0, 0.0))
}

/// Everything on the image that looks at all like one of the shapes, best first.
pub fn find(image: &Image, shapes: &[Shape]) -> Vec<Place> {
    let first = places(image, shapes, &SIZES, &[]);
    let sure = gap(&first).0.clamp(0.6, 0.8);
    let own: Vec<Shape> = shapes
        .iter()
        .enumerate()
        .map(|(index, shape)| {
            let members: Vec<(&Image, Rect)> = first
                .iter()
                .filter(|place| place.class == shape.class && place.score >= sure && place.class_margin >= 0.02 && place.rect.inside(image, 2.0))
                .filter(|place| {
                    // Of several shapes of one class, the one closest in size.
                    let off = |other: &Shape| cost(other, &place.rect);
                    shapes
                        .iter()
                        .enumerate()
                        .filter(|(_, other)| other.class == shape.class)
                        .min_by(|a, b| off(a.1).total_cmp(&off(b.1)))
                        .is_some_and(|(nearest, _)| nearest == index)
                })
                .map(|place| (image, place.rect))
                .collect();
            if members.len() >= OWN_OBJECTS {
                shape_of(shape.class, &members).unwrap_or_else(|| shape.clone())
            } else {
                shape.clone()
            }
        })
        .collect();
    places(image, &own, &SIZES[..1], &first)
}

/// A gap this wide separates the objects from the background.
const CLEAR_GAP: f32 = 0.1;
/// A place the border cuts is doubtful this far below the line between objects and background.
const CUT_DOUBT: f32 = 0.03;
/// How much better its class must fit than every other, as a part of what is usual for that class on the image: two
/// classes that look alike are always close together, and then a small lead still says which one it is.
const CLASS_LEAD: f32 = 0.2;
const CLASS_LEAD_LEAST: f32 = 0.004;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    /// The objects, best match first.
    pub boxes: Vec<Place>,
    /// For each box: another class fits nearly as well.
    pub class_unclear: Vec<bool>,
    /// Places without a box that may hold an object all the same.
    pub unboxed: Vec<Place>,
    /// Objects and background are clearly apart.
    pub clear: bool,
    /// Classes every example shows and this image does not.
    pub absent: Vec<usize>,
    /// Far fewer objects than on any example: it may be another kind of image.
    pub few: bool,
    /// Objects the border cuts, left out as on the examples.
    pub left_out: usize,
}

/// What the person does with objects the image border cuts.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AtBorder {
    Labelled,
    LeftOut,
    /// No example shows one.
    NotShown,
}

/// Splits what `find` saw into objects, doubtful places and background.
pub fn judge(mut places: Vec<Place>, at_border: AtBorder) -> Found {
    let (cut, width) = gap(&places);
    let before = places.len();
    places.retain(|place| !place.cut || at_border != AtBorder::LeftOut || place.score < cut);
    let left_out = before - places.len();
    let (boxes, rest): (Vec<Place>, Vec<Place>) = places.into_iter().partition(|place| place.score >= cut);
    let clear = width >= CLEAR_GAP;
    let class_unclear = boxes
        .iter()
        .map(|place| {
            let usual = median(boxes.iter().filter(|other| other.class == place.class).map(|other| other.class_margin).collect());
            place.class_margin < (usual * CLASS_LEAD).max(CLASS_LEAD_LEAST)
        })
        .collect();
    let doubt = |place: &Place| match (place.cut, at_border) {
        (true, AtBorder::LeftOut) => false,
        (true, AtBorder::NotShown) if clear => place.score >= cut - CUT_DOUBT,
        (false, _) if clear => false,
        _ => place.score >= cut - CLEAR_GAP,
    };
    let unboxed = rest.into_iter().filter(doubt).collect();
    Found { boxes, class_unclear, unboxed, clear, absent: Vec::new(), few: false, left_out }
}

/// An image with less than this part of the objects of the emptiest example is not like the examples.
const FEW: f32 = 0.4;

#[derive(Debug, Deserialize)]
pub struct FolderExample {
    pub path: PathBuf,
    pub boxes: Vec<(usize, Rect)>,
}

#[derive(Debug, Serialize)]
pub struct FolderImage {
    pub width: usize,
    pub height: usize,
    pub found: Found,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    /// (class, width, height, example boxes) of every shape.
    pub shapes: Vec<(usize, f32, f32, usize)>,
    pub at_border: AtBorder,
    /// The same search on the examples themselves.
    pub examples: Vec<FolderImage>,
    /// None where `decode_gray` cannot read the file: the page labels that one.
    pub images: Vec<Option<FolderImage>>,
}

/// Labels `images` from the examples, several at once. None when an example is not a file `decode_gray` reads, when no
/// example box can be used, or when `cancelled` says so.
pub fn label_folder(
    examples: &[FolderExample],
    images: &[PathBuf],
    cancelled: impl Fn() -> bool + Sync + Send,
    done: impl Fn() + Sync + Send,
) -> Option<Folder> {
    // One core stays free for the window.
    let cores = std::thread::available_parallelism().map_or(1, usize::from);
    let pool = rayon::ThreadPoolBuilder::new().num_threads(cores.saturating_sub(1).max(1)).build().ok()?;
    pool.install(|| run(examples, images, cancelled, done))
}

fn run(examples: &[FolderExample], images: &[PathBuf], cancelled: impl Fn() -> bool + Sync + Send, done: impl Fn() + Sync + Send) -> Option<Folder> {
    let open = |path: &PathBuf| decode_gray(path).map(|gray| Image::new(&gray.pixels, gray.width as usize, gray.height as usize));
    let opened: Vec<Image> = examples.par_iter().map(|example| open(&example.path)).collect::<Option<_>>()?;
    let shapes = learn(&opened.iter().zip(examples).map(|(image, example)| Example { image, boxes: &example.boxes }).collect::<Vec<_>>());
    if shapes.is_empty() {
        return None;
    }
    let seen: Vec<Vec<Place>> = opened.par_iter().map(|image| find(image, &shapes)).collect();
    let cut_boxes = |image: &Image, example: &FolderExample| example.boxes.iter().any(|(_, rect)| !rect.inside(image, TOUCHING));
    let at_border = if opened.iter().zip(examples).any(|(image, example)| cut_boxes(image, example)) {
        AtBorder::Labelled
    } else if examples.iter().any(|example| images.contains(&example.path)) {
        // An example that is searched itself is only begun: what it does not show yet says nothing.
        AtBorder::NotShown
    } else if seen.iter().any(|places| places.iter().any(|place| place.cut && place.score >= gap(places).0 - CUT_DOUBT)) {
        AtBorder::LeftOut
    } else {
        AtBorder::NotShown
    };
    let everywhere: Vec<usize> =
        shapes.iter().map(|shape| shape.class).filter(|class| examples.iter().all(|example| example.boxes.iter().any(|(other, _)| other == class))).collect();
    let fewest = examples.iter().map(|example| example.boxes.len()).min().unwrap_or(0);
    let label = |image: &Image, places: Vec<Place>| {
        let mut found = judge(places, at_border);
        found.absent = everywhere.iter().copied().filter(|class| !found.boxes.iter().any(|place| place.class == *class)).collect();
        found.absent.dedup();
        found.few = (found.boxes.len() as f32) < fewest as f32 * FEW;
        FolderImage { width: image.width, height: image.height, found }
    };
    let own = opened.iter().zip(seen).map(|(image, places)| label(image, places)).collect();
    let images = images
        .par_iter()
        .map(|path| {
            if cancelled() {
                return None;
            }
            let result = open(path).map(|image| label(&image, find(&image, &shapes)));
            done();
            Some(result)
        })
        .collect::<Option<_>>()?;
    Some(Folder { shapes: shapes.iter().map(|shape| (shape.class, shape.width, shape.height, shape.boxes)).collect(), at_border, examples: own, images })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A gray field with noise; class 0 is a bright square, class 1 a dark one with a bright rim.
    fn picture(objects: &[(usize, Rect)], seed: u32) -> Image {
        let (width, height) = (400usize, 300usize);
        let mut state = seed;
        let mut gray: Vec<u8> = (0..width * height)
            .map(|_| {
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                (110 + (state >> 28)) as u8
            })
            .collect();
        for (class, rect) in objects {
            for y in rect.y0.max(0.0) as usize..(rect.y1 as usize).min(height) {
                for x in rect.x0.max(0.0) as usize..(rect.x1 as usize).min(width) {
                    let (px, py) = (x as f32, y as f32);
                    let rim = px < rect.x0 + 5.0 || py < rect.y0 + 5.0 || px >= rect.x1 - 5.0 || py >= rect.y1 - 5.0;
                    gray[y * width + x] = if *class == 0 || rim { 200 } else { 60 };
                }
            }
        }
        Image::new(&gray, width, height)
    }

    fn square(x0: f32, y0: f32, side: f32) -> Rect {
        Rect { x0, y0, x1: x0 + side, y1: y0 + side }
    }

    #[test]
    fn finds_every_object_with_its_class_and_size_on_another_image() {
        let shown = [(0, square(40.0, 40.0, 30.0)), (0, square(120.0, 50.0, 30.0)), (1, square(200.0, 60.0, 30.0)), (1, square(60.0, 160.0, 30.0))];
        let example = picture(&shown, 1);
        let shapes = learn(&[Example { image: &example, boxes: &shown }]);
        assert_eq!(shapes.len(), 2);
        // One is larger, one is cut by the border.
        let truth = [
            (0, square(70.0, 30.0, 34.0)),
            (1, square(180.0, 40.0, 30.0)),
            (0, square(300.0, 120.0, 30.0)),
            (1, square(90.0, 200.0, 30.0)),
            (1, square(-10.0, 100.0, 30.0)),
        ];
        let found = judge(find(&picture(&truth, 2), &shapes), AtBorder::Labelled);
        assert_eq!((found.boxes.len(), found.clear, found.unboxed.len()), (5, true, 0));
        assert!(found.class_unclear.iter().all(|unclear| !unclear));
        for (class, rect) in truth {
            let place = found.boxes.iter().find(|place| place.rect.share(&rect) > 0.8).expect("found");
            assert_eq!((place.class, place.cut), (class, rect.x0 < 0.0));
            if !place.cut {
                assert!(
                    [place.rect.x0 - rect.x0, place.rect.y0 - rect.y0, place.rect.x1 - rect.x1, place.rect.y1 - rect.y1].iter().all(|off| off.abs() <= 1.0),
                    "{place:?}"
                );
            }
        }
        assert_eq!(judge(find(&picture(&truth, 2), &shapes), AtBorder::LeftOut).left_out, 1);
    }

    #[test]
    fn hands_over_what_it_cannot_decide() {
        let place = |x: f32, score: f32, class_margin: f32, cut: bool| Place { class: 0, rect: square(x, 50.0, 20.0), cut, score, class_margin };
        // The third box fits another class nearly as well; the cut place lies just under the line at 0.7.
        let found = judge(
            vec![
                place(0.0, 0.92, 0.3, false),
                place(50.0, 0.9, 0.3, false),
                place(100.0, 0.88, 0.02, false),
                place(150.0, 0.68, 0.3, true),
                place(200.0, 0.52, 0.3, false),
            ],
            AtBorder::NotShown,
        );
        assert_eq!((found.boxes.len(), found.class_unclear, found.unboxed.len(), found.clear), (3, vec![false, false, true], 1, true));
        // Scores without a gap: the places under the line are reported.
        let found = judge((0..10).map(|i| place(i as f32 * 30.0, 0.9 - i as f32 * 0.04, 0.3, false)).collect(), AtBorder::NotShown);
        assert!(!found.clear && !found.unboxed.is_empty());
        assert!(find(&picture(&[], 3), &[]).is_empty());
    }
    #[test]
    fn boxes_what_the_border_cuts_when_the_example_is_only_begun() {
        let truth = [
            (0, square(70.0, 30.0, 30.0)),
            (0, square(300.0, 120.0, 30.0)),
            (1, square(180.0, 40.0, 30.0)),
            (1, square(90.0, 200.0, 30.0)),
            (1, square(-10.0, 100.0, 30.0)),
        ];
        let path = std::env::temp_dir().join(format!("el-begun-{}.png", std::process::id()));
        let image = picture(&truth, 2);
        let mut encoder = png::Encoder::new(std::fs::File::create(&path).unwrap(), 400, 300);
        encoder.set_color(png::ColorType::Grayscale);
        encoder.write_header().unwrap().write_image_data(&image.data.iter().map(|value| *value as u8).collect::<Vec<_>>()).unwrap();
        // Two boxes drawn, the same image searched: the cut one is missing because nobody got to it, not on purpose.
        let begun = FolderExample { path: path.clone(), boxes: vec![truth[0], truth[2]] };
        let folder = label_folder(&[begun], std::slice::from_ref(&path), || false, || ()).expect("searched");
        std::fs::remove_file(&path).unwrap();
        assert_eq!((folder.at_border, folder.images[0].as_ref().unwrap().found.boxes.len()), (AtBorder::NotShown, 5));
    }
}
