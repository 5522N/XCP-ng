// VENDORED, DO NOT EDIT: three.js r185 add-on (npm three@0.185.1), examples/jsm/shaders/CopyShader.js, written by web-dev/vendor-addons.mjs.
// Licence: MIT (Copyright 2010-2026 three.js authors). https://threejs.org
// Source: npm tarball three-0.185.1.tgz, dist.integrity sha512-5aojFCXKwnjBRZvUnt3WFfEcvUJgkN5LlijRFN95hMy8WVkG4I0QNcJE+OuWvuJ0bOdStrbfXn0pkd6/QyiAlg== (the same tarball as ../../three.*.min.js).
// One change: every import of the bare specifier three now names '../../three.module.min.js' (this folder's own module: one THREE instance).
// SHA-256 of the upstream file (before that change, without this 5-line header): a33057d5ac91c43304c186ac0e8816e62bb2ed471d3a00ff3018dfd5c0389718
/**
 * @module CopyShader
 * @three_import import { CopyShader } from 'three/addons/shaders/CopyShader.js';
 */

/**
 * Full-screen copy shader pass.
 *
 * @constant
 * @type {ShaderMaterial~Shader}
 */
const CopyShader = {

	name: 'CopyShader',

	uniforms: {

		'tDiffuse': { value: null },
		'opacity': { value: 1.0 }

	},

	vertexShader: /* glsl */`

		varying vec2 vUv;

		void main() {

			vUv = uv;
			gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );

		}`,

	fragmentShader: /* glsl */`

		uniform float opacity;

		uniform sampler2D tDiffuse;

		varying vec2 vUv;

		void main() {

			vec4 texel = texture2D( tDiffuse, vUv );
			gl_FragColor = opacity * texel;


		}`

};

export { CopyShader };
