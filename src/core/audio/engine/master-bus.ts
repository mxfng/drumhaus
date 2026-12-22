/**
 * Master bus audio processing.
 *
 * Cohesive class owning the master bus graph: parallel compression, split
 * filter, phaser/reverb sends, saturation, EQ, output limiting, and a hard
 * output ceiling.
 * All methods take MasterChainSettings in canonical units; the stores already
 * hold canonical values, so the bridge (core/audio/bridge) forwards them
 * directly with no knob mapping.
 */

import {
  BiquadFilter,
  Compressor,
  Delay,
  Filter,
  Gain,
  Limiter,
  Phaser,
  Reverb,
  WaveShaper,
  type DestinationInstance,
  type ToneAudioNode,
} from "tone/build/esm/index";

import type { CanonicalFilter } from "@/core/audio/canonical/filter";
import {
  MASTER_COMP_KNEE,
  MASTER_COMP_LATENCY,
  MASTER_COMP_MAKEUP_GAIN,
  MASTER_COMP_RELEASE,
  MASTER_FILTER_RANGE,
  MASTER_HIGH_SHELF_FREQ,
  MASTER_HIGH_SHELF_GAIN,
  MASTER_LIMITER_THRESHOLD,
  MASTER_OUTPUT_CEILING,
  MASTER_OUTPUT_CEILING_CURVE_LENGTH,
  MASTER_PHASER_BASE_FREQUENCY,
  MASTER_PHASER_FREQUENCY,
  MASTER_PHASER_OCTAVES,
  MASTER_PHASER_PRE_FILTER_FREQ,
  MASTER_PHASER_Q,
  MASTER_PRESENCE_FREQ,
  MASTER_PRESENCE_GAIN,
  MASTER_PRESENCE_Q,
  MASTER_REVERB_PRE_FILTER_FREQ,
  MASTER_SATURATION_OVERSAMPLE,
} from "./constants";
import { Saturation } from "./fx/saturation";
import {
  applySplitFilterWithRamp,
  createSplitFilterNode,
} from "./fx/split-filter";

/**
 * Master chain settings in canonical/engine values, ready to apply to audio
 * nodes. The canonical MasterChainCanonical shape lives in
 * bridge/engine-params.ts.
 */
type MasterChainSettings = {
  // Split filter settings (single filter that switches type, same as instrument filter)
  filter: CanonicalFilter; // Canonical { side, cutoffHz }; the engine derives node frequencies
  saturationWet: number;
  saturationAmount: number;
  phaserWet: number;
  reverbWet: number;
  reverbDecay: number;
  compThreshold: number;
  compRatio: number;
  compAttack: number;
  compMix: number; // 0-1 wet/dry mix for parallel compression
  masterVolume: number;
};

/**
 * Master bus runtime nodes (internal implementation detail).
 * Represents the complete audio graph for master bus processing.
 */
interface MasterBusNodes {
  // Compressor section (front of chain with parallel compression)
  compressor: Compressor;
  compMakeupGain: Gain<"decibels">; // Fixed makeup gain after compressor
  compWetGain: Gain; // Controls wet (compressed) signal level
  compDryDelay: Delay; // Compensates for compressor latency
  compDryGain: Gain; // Controls dry (uncompressed) signal level
  // Filters
  lowPassFilter: Filter;
  highPassFilter: Filter;
  // Phaser send
  phaserPreFilter: Filter; // High-pass to keep sub bass out of phaser
  phaser: Phaser;
  phaserSendGain: Gain; // Controls phaser send amount
  // Reverb send
  reverbPreFilter: Filter; // High-pass to keep low end out of reverb
  reverb: Reverb;
  reverbSendGain: Gain; // Controls reverb send amount
  // Output processing
  saturation: Saturation; // User-controllable crunchier saturation for drums
  presenceDip: BiquadFilter; // Tames harsh 3-5kHz range
  highShelf: BiquadFilter; // Rolls off harsh highs
  limiter: Limiter;
  outputCeiling: WaveShaper; // Hard clamp at MASTER_OUTPUT_CEILING (see #346)
}

/**
 * Master bus: parallel compression, split filter, FX sends, and output
 * limiting. Shared between online and offline contexts.
 */
class MasterBus {
  private nodes: MasterBusNodes;
  /**
   * The destination this bus was built against, retained so applySettings
   * always targets the bus's OWN context (live buses set the live
   * destination volume, offline buses the offline render's). Both the
   * global destination and offline destinations expose a volume param in
   * Tone 15, so no bus-owned volume node is needed.
   */
  private readonly destination: DestinationInstance;
  /**
   * Copy of the settings applied by the last applySettings call, used to
   * diff incoming pushes so unchanged fields never touch their nodes.
   */
  private appliedSettings: MasterChainSettings | null = null;

  private constructor(nodes: MasterBusNodes, destination: DestinationInstance) {
    this.nodes = nodes;
    this.destination = destination;
  }

  /**
   * Builds the master bus from settings and chains it to a destination.
   * Shared between online and offline contexts.
   *
   * @param settings The master chain settings (domain values)
   * @param destination The destination node (getDestination() for online, offline destination for export)
   */
  static async create(
    settings: MasterChainSettings,
    destination: DestinationInstance,
  ): Promise<MasterBus> {
    const nodes = await buildMasterBusNodes(settings);
    const bus = new MasterBus(nodes, destination);
    bus.applySettings(settings);
    connectMasterBusNodes(nodes, destination);
    return bus;
  }

  /**
   * Connects an input source to the master bus.
   * Routes the source into the parallel compression section.
   *
   * Signal splits at input:
   * - Wet path: through compressor
   * - Dry path: through latency-compensated delay
   */
  connectInput(source: ToneAudioNode): void {
    source.connect(this.nodes.compressor); // Wet path
    source.connect(this.nodes.compDryDelay); // Dry path (latency comp)
  }

  /**
   * Applies master chain settings (domain values) to the bus nodes.
   *
   * Diffs against the previously applied settings and only touches fields
   * whose values changed: assigning reverb.decay re-renders the impulse
   * response and the split filter schedules param ramps, so re-applying
   * every field on every master push would be wasteful and audibly
   * disruptive.
   */
  applySettings(settings: MasterChainSettings): void {
    const nodes = this.nodes;
    const prev = this.appliedSettings;
    const changed = (field: keyof MasterChainSettings): boolean =>
      !prev || prev[field] !== settings[field];
    // The filter is a canonical `{ side, cutoffHz }` object, so a reference
    // check would re-ramp on every push; diff it by value instead.
    const filterChanged =
      !prev ||
      prev.filter.side !== settings.filter.side ||
      prev.filter.cutoffHz !== settings.filter.cutoffHz;

    // Compressor settings
    if (changed("compThreshold")) {
      nodes.compressor.threshold.value = settings.compThreshold;
    }
    if (changed("compRatio")) {
      nodes.compressor.ratio.value = settings.compRatio;
    }
    if (changed("compAttack")) {
      nodes.compressor.attack.value = settings.compAttack;
    }
    // Parallel compression wet/dry mix
    if (changed("compMix")) {
      nodes.compWetGain.gain.value = settings.compMix;
      nodes.compDryGain.gain.value = 1 - settings.compMix;
    }

    // Split filter settings (same as instrument filter implementation)
    if (filterChanged) {
      applySplitFilterWithRamp(
        nodes.lowPassFilter,
        nodes.highPassFilter,
        settings.filter,
        {
          minFrequency: MASTER_FILTER_RANGE[0],
          maxFrequency: MASTER_FILTER_RANGE[1],
        },
      );
    }

    // Saturation wet/dry mix
    if (changed("saturationAmount")) {
      nodes.saturation.distortion = settings.saturationAmount;
    }
    if (changed("saturationWet")) {
      nodes.saturation.wet = settings.saturationWet;
    }

    // Effect send settings
    if (changed("phaserWet")) {
      nodes.phaserSendGain.gain.value = settings.phaserWet;
    }
    if (changed("reverbWet")) {
      nodes.reverbSendGain.gain.value = settings.reverbWet;
    }
    // Guarded because assigning decay kicks off an async re-render of the
    // reverb impulse response.
    if (changed("reverbDecay")) {
      nodes.reverb.decay = settings.reverbDecay;
    }

    // Master volume is applied to the RETAINED destination, never the
    // global one: a live bus can no longer write into an in-flight offline
    // render (Tone swaps the global context during Offline callbacks), and
    // offline buses always target their own render's output.
    if (changed("masterVolume")) {
      this.destination.volume.value = settings.masterVolume;
    }

    // Copied so later mutation of the caller's object cannot corrupt the diff.
    this.appliedSettings = { ...settings };
  }

  /**
   * Connects a read-only tap (e.g. a meter) to the bus output, AFTER the
   * limiter and output ceiling, so the tap observes exactly the signal that
   * reaches the destination. Disposing the bus disconnects the tap along
   * with the ceiling; callers that keep tap nodes alive across rebuilds
   * must reconnect them to the replacement bus.
   */
  connectOutputTap(tap: ToneAudioNode): void {
    this.nodes.outputCeiling.connect(tap);
  }

  /**
   * Disposes all master bus nodes.
   * Handles errors gracefully to prevent crashes during cleanup.
   */
  dispose(): void {
    const nodes = this.nodes;

    const nodesToDispose = [
      { name: "compressor", node: nodes.compressor },
      { name: "compMakeupGain", node: nodes.compMakeupGain },
      { name: "compWetGain", node: nodes.compWetGain },
      { name: "compDryDelay", node: nodes.compDryDelay },
      { name: "compDryGain", node: nodes.compDryGain },
      { name: "lowPassFilter", node: nodes.lowPassFilter },
      { name: "highPassFilter", node: nodes.highPassFilter },
      { name: "phaserPreFilter", node: nodes.phaserPreFilter },
      { name: "phaser", node: nodes.phaser },
      { name: "phaserSendGain", node: nodes.phaserSendGain },
      { name: "reverbPreFilter", node: nodes.reverbPreFilter },
      { name: "reverb", node: nodes.reverb },
      { name: "reverbSendGain", node: nodes.reverbSendGain },
      { name: "saturation", node: nodes.saturation },
      { name: "presenceDip", node: nodes.presenceDip },
      { name: "highShelf", node: nodes.highShelf },
      { name: "limiter", node: nodes.limiter },
      { name: "outputCeiling", node: nodes.outputCeiling },
    ];

    for (const { name, node } of nodesToDispose) {
      try {
        node.dispose();
      } catch (error) {
        console.warn(`Error disposing ${name}:`, error);
      }
    }
  }
}

// -----------------------------------------------------------------------------
// Node construction
// -----------------------------------------------------------------------------

/**
 * Builds the master bus audio nodes from settings.
 * Orchestrates all FX section creation.
 */
async function buildMasterBusNodes(
  settings: MasterChainSettings,
): Promise<MasterBusNodes> {
  const compressorNodes = createCompressorSection(settings);
  const filterNodes = createFilterSection(settings);
  const phaserNodes = createPhaserSection(settings);
  const reverbNodes = await createReverbSection(settings);
  const outputNodes = createOutputSection(settings);

  return {
    ...compressorNodes,
    ...filterNodes,
    ...phaserNodes,
    ...reverbNodes,
    ...outputNodes,
  };
}

/**
 * Creates parallel compression section with API 2500-style settings.
 * Signal splits into wet (compressed) and dry paths, then recombines.
 */
function createCompressorSection(settings: MasterChainSettings) {
  // Main compressor with punchy transient response
  const compressor = new Compressor({
    threshold: settings.compThreshold,
    ratio: settings.compRatio,
    attack: settings.compAttack,
    release: MASTER_COMP_RELEASE,
    knee: MASTER_COMP_KNEE, // Hard knee for punchy transients
  });

  // Fixed makeup gain compensates for gain reduction (+1.5dB)
  const compMakeupGain = new Gain(MASTER_COMP_MAKEUP_GAIN, "decibels");

  // Parallel compression wet/dry mix
  const compWetGain = new Gain(settings.compMix);
  const compDryGain = new Gain(1 - settings.compMix);

  // Delay compensates for compressor lookahead latency to keep wet/dry in phase
  const compDryDelay = new Delay(MASTER_COMP_LATENCY);

  return {
    compressor,
    compMakeupGain,
    compWetGain,
    compDryDelay,
    compDryGain,
  };
}

/**
 * Creates split filter section (LP on left, HP on right).
 * Uses dedicated nodes to avoid type switching artifacts.
 */
function createFilterSection(settings: MasterChainSettings) {
  const lowPassFilter = createSplitFilterNode(
    MASTER_FILTER_RANGE[1],
    "lowpass",
  );
  const highPassFilter = createSplitFilterNode(
    MASTER_FILTER_RANGE[0],
    "highpass",
  );

  // Apply initial filter
  applySplitFilterWithRamp(lowPassFilter, highPassFilter, settings.filter, {
    minFrequency: MASTER_FILTER_RANGE[0],
    maxFrequency: MASTER_FILTER_RANGE[1],
  });

  return { lowPassFilter, highPassFilter };
}

/**
 * Creates phaser effect with parallel send architecture.
 * Pre-filter keeps sub bass out of modulation for cleaner low end.
 */
function createPhaserSection(settings: MasterChainSettings) {
  // High-pass filter before phaser keeps sub bass clean
  const phaserPreFilter = new Filter(MASTER_PHASER_PRE_FILTER_FREQ, "highpass");

  const phaser = new Phaser({
    frequency: MASTER_PHASER_FREQUENCY,
    octaves: MASTER_PHASER_OCTAVES,
    baseFrequency: MASTER_PHASER_BASE_FREQUENCY,
    Q: MASTER_PHASER_Q,
    wet: 1, // 100% wet - dry signal is handled by parallel path
  });

  // Send gain controls how much phaser is mixed back in
  const phaserSendGain = new Gain(settings.phaserWet);

  return { phaserPreFilter, phaser, phaserSendGain };
}

/**
 * Creates reverb effect with parallel send architecture.
 * Pre-filter keeps kick/bass dry for tight low end.
 */
async function createReverbSection(settings: MasterChainSettings) {
  // High-pass filter before reverb keeps kick/bass dry
  const reverbPreFilter = new Filter(MASTER_REVERB_PRE_FILTER_FREQ, "highpass");

  const reverb = new Reverb({
    decay: settings.reverbDecay,
    wet: 1, // 100% wet - dry signal is handled by parallel path
  });
  await reverb.generate(); // Required before first use

  // Send gain controls how much reverb is mixed back in
  const reverbSendGain = new Gain(settings.reverbWet);

  return { reverbPreFilter, reverb, reverbSendGain };
}

/**
 * Builds the output ceiling's WaveShaper curve: exact identity below
 * +/-MASTER_OUTPUT_CEILING, hard clamp above. The curve length puts the
 * ceiling exactly on the curve's sample grid, so the node's linear
 * interpolation reproduces clamp(x) exactly and signal below the ceiling is
 * mathematically untouched (see MASTER_OUTPUT_CEILING_CURVE_LENGTH).
 */
function createOutputCeilingCurve(): Float32Array {
  const length = MASTER_OUTPUT_CEILING_CURVE_LENGTH;
  const curve = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const x = (i / (length - 1)) * 2 - 1;
    curve[i] = Math.min(
      MASTER_OUTPUT_CEILING,
      Math.max(-MASTER_OUTPUT_CEILING, x),
    );
  }
  return curve;
}

/**
 * Creates output processing chain: saturation -> EQ -> limiting -> ceiling.
 * Tames harsh frequencies and prevents clipping.
 */
function createOutputSection(settings: MasterChainSettings) {
  // Drum saturation: crunchier user-controllable distortion
  // Built from plain Gains, not Tone's Distortion: a Tone Effect's CrossFade
  // can come up permanently silent, and this node is in series (see
  // fx/saturation.ts).
  const saturation = new Saturation({
    distortion: settings.saturationAmount,
    oversample: MASTER_SATURATION_OVERSAMPLE,
    wet: settings.saturationWet,
  });

  // Presence dip - tames harsh 3-5kHz "ice pick" frequencies
  const presenceDip = new BiquadFilter({
    frequency: MASTER_PRESENCE_FREQ,
    type: "peaking",
    Q: MASTER_PRESENCE_Q,
    gain: MASTER_PRESENCE_GAIN,
  });

  // High shelf rolloff - tames harsh hi-hats and sibilance
  const highShelf = new BiquadFilter({
    frequency: MASTER_HIGH_SHELF_FREQ,
    type: "highshelf",
    gain: MASTER_HIGH_SHELF_GAIN,
  });

  const limiter = new Limiter(MASTER_LIMITER_THRESHOLD);

  // Hard output ceiling (#346): the Limiter above is a ratio-20
  // DynamicsCompressorNode with a 30 dB default soft knee and a 3ms attack,
  // NOT a brickwall - transient-heavy material overshoots 0 dBFS and used
  // to clip at the 16-bit PCM encode in exports (and at the DAC live). The
  // ceiling deterministically clamps those overshoot peaks; everything
  // below it passes through untouched. Shared by the live and offline
  // graphs, so exports stay sonically identical to playback.
  const outputCeiling = new WaveShaper(createOutputCeilingCurve());

  return { saturation, presenceDip, highShelf, limiter, outputCeiling };
}

// -----------------------------------------------------------------------------
// Routing
// -----------------------------------------------------------------------------

/**
 * Chains master bus nodes in the correct order.
 *
 * @param nodes The master bus nodes.
 * @param destination The destination node to chain to
 *        (e.g., getDestination() for online, or offline destination for export).
 */
function connectMasterBusNodes(
  nodes: MasterBusNodes,
  destination: DestinationInstance,
): void {
  // Compressor section (front of chain with parallel compression)
  // Wet path: compressor -> makeup gain -> wet gain
  nodes.compressor.chain(nodes.compMakeupGain, nodes.compWetGain);
  // Dry path: delay (latency compensation) -> dry gain
  nodes.compDryDelay.connect(nodes.compDryGain);
  // Both wet and dry paths sum into the low pass filter
  nodes.compWetGain.connect(nodes.lowPassFilter);
  nodes.compDryGain.connect(nodes.lowPassFilter);

  // Input filters (after compressor section)
  nodes.lowPassFilter.chain(nodes.highPassFilter);

  // Parallel phaser send: filtered to keep sub bass clean
  nodes.highPassFilter.connect(nodes.phaserPreFilter);
  nodes.phaserPreFilter.chain(nodes.phaser, nodes.phaserSendGain);
  nodes.phaserSendGain.connect(nodes.saturation);

  // Parallel reverb send: filtered to keep low end dry
  nodes.highPassFilter.connect(nodes.reverbPreFilter);
  nodes.reverbPreFilter.chain(nodes.reverb, nodes.reverbSendGain);
  nodes.reverbSendGain.connect(nodes.saturation);

  // Output chain: drum saturation (user-controllable) -> EQ -> limiter ->
  // hard output ceiling (#346)
  nodes.highPassFilter.connect(nodes.saturation);
  nodes.saturation.chain(
    nodes.presenceDip,
    nodes.highShelf,
    nodes.limiter,
    nodes.outputCeiling,
    destination,
  );
}

export { MasterBus };
export type { MasterChainSettings };
